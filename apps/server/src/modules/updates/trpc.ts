import { type CommandDef, defineCommands } from '@podium/commands'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { derivedFamilyProcedures, familyState } from '../derived-family'
import type { WriteRoute } from '../write-routes/builder'
import { plainRoute } from '../write-routes/plain'
import { syncRoute } from '../write-routes/sync'
import { assertMayUpdate, startUpdateOperation } from './handlers'
import { UPDATE_OPERATION_KIND, UPDATE_STEP_MACHINES, type UpdateSurface } from './operation'
import type { UPDATE_PLAIN_HANDLERS, UpdateCommandName, updateCommands } from './plain-family'
import { UPDATE_QUERIES } from './queries'

export * from './handlers'
export { UPDATE_PLAIN_REGISTRATIONS } from './plain-family'

type PlainUpdateProcedure<N extends UpdateCommandName, Out> = WriteRoute<
  z.input<(typeof updateCommands.defs)[N]['input']>,
  Awaited<Out>
>

/** One update command's route, answering a refusal as it always did. */
function plainUpdate<N extends UpdateCommandName>(
  name: N,
): PlainUpdateProcedure<N, ReturnType<(typeof UPDATE_PLAIN_HANDLERS)[N]>> {
  return plainRoute(`updates.${name}`, {
    refused: (refusal) => {
      if (refusal.kind === 'invalid') {
        throw new TRPCError({ code: 'BAD_REQUEST', cause: refusal.error })
      }
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `updates.${name} is not permitted for this caller`,
      })
    },
  })
}

/**
 * The update writes that are effect records (POD-6358): the declarations their
 * old routes are served under. Each reaches `effects.create`.
 */
const updateEffectRoutes = defineCommands('updates', {
  start: {
    input: z.object({ surface: z.string().max(4096).optional() }).optional(),
    action: 'write',
    exposure: ['trpc'],
  },
  retry: { input: z.object({ id: z.string().max(4096) }), action: 'write', exposure: ['trpc'] },
} satisfies Record<'start' | 'retry', CommandDef>)

const effectRoute = (name: keyof typeof updateEffectRoutes.defs) => ({
  command: { name: `updates.${name}`, def: updateEffectRoutes.defs[name] },
  registration: 'effects.create',
})

export function updateProcedures() {
  return {
    ...derivedFamilyProcedures({
      family: 'updates',
      service: (state) => state,
      queries: UPDATE_QUERIES,
    }),
    approveProposal: plainUpdate('approveProposal'),
    checkNow: plainUpdate('checkNow'),
    repairPayload: plainUpdate('repairPayload'),
    repairCompatibility: plainUpdate('repairCompatibility'),
    /**
     * The one human click, as a durable operation (§3.2). Answers the operation
     * itself so the caller can render it immediately and then follow
     * `operations.active` — there is no second endpoint to learn.
     */
    start: syncRoute({
      ...effectRoute('start'),
      input: updateEffectRoutes.defs.start.input,
      run: async ({ ctx, input }) => {
        const started = await startUpdateOperation(ctx, {
          ...(input?.surface ? { surface: input.surface as UpdateSurface } : {}),
        })
        return {
          operationId: started.operationId,
          alreadyRunning: started.alreadyRunning,
          operation: started.operation,
        }
      },
    }),

    /**
     * RETRY (§3.2): a NEW operation whose plan is the remainder — the machines
     * that are still not at the target — linked to the one it retries. History
     * stays honest: the failure is not overwritten by its own second attempt.
     */
    retry: syncRoute({
      ...effectRoute('retry'),
      input: updateEffectRoutes.defs.retry.input,
      run: async ({ ctx, input }) => {
        assertMayUpdate(ctx)
        // The row, in any process (POD-8127).
        const row = await familyState(ctx).store.operations.get(input.id)
        if (row?.kind !== UPDATE_OPERATION_KIND) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'That update is no longer on record.',
          })
        }
        const previous = row.operation
        const machinesStep = (previous?.steps ?? []).find(
          (step) => step.id === UPDATE_STEP_MACHINES,
        )
        // The REMAINDER, from the failed operation's own record of where each
        // place got to. A place that reached the target is not retried — that is
        // what makes "Try again" cheap after a half-applied update (§8).
        const remainder = (machinesStep?.places ?? [])
          .filter((place) => place.state !== 'current')
          .map((place) => place.id)
        const started = await startUpdateOperation(ctx, {
          retryOf: input.id,
          ...(remainder.length > 0 ? { onlyMachines: remainder } : {}),
        })
        return {
          operationId: started.operationId,
          alreadyRunning: started.alreadyRunning,
          operation: started.operation,
        }
      },
    }),
  }
}
