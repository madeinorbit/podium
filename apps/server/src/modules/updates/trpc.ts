import { type CommandDef, defineCommands } from '@podium/commands'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import {
  canSeeMachine,
  machineUseDecision,
  ownershipSnapshotFromMachines,
} from '../../machine-access'
import { t } from '../../trpc'
import { familyState } from '../derived-family'
import type { WriteRoute } from '../write-routes/builder'
import { plainRoute } from '../write-routes/plain'
import { syncRoute } from '../write-routes/sync'
import {
  assertMayUpdate,
  assertServerUpdatesHere,
  releaseProposalFor,
  serverPlacementOf,
  startUpdateOperation,
  updateFleet,
  updateRolloutOf,
} from './handlers'
import { UPDATE_OPERATION_KIND, UPDATE_STEP_MACHINES, type UpdateSurface } from './operation'
import type { UPDATE_PLAIN_HANDLERS, UpdateCommandName, updateCommands } from './plain-family'
import { readUpdateSpacePreview } from './space-preview'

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
    /** Separate informational request. Never called by start/retry. */
    checkSpace: t.procedure
      .input(
        z
          .object({
            scope: z.enum(['operation', 'all']).optional(),
            expectedVersion: z.string().max(4096).optional(),
          })
          .optional(),
      )
      .query(async ({ ctx, input }) => {
        // The space check asks each machine's supervisor, a link only the self-hosted server's
        // own process holds: a hosted one refuses, as the rollout does (POD-8408).
        const rollout = updateRolloutOf(ctx)
        const state = familyState(ctx)
        const rows = await state.store.machines.listMachines()
        // Reuse the directory read: one grouped grant read supplies this call's
        // existing SEE/USE policy, without querying separately for each machine.
        const ownership = await ownershipSnapshotFromMachines({
          ownershipRows: () => rows,
          grantsForMachines: (ids) => state.store.grants.listForResources('machine', ids),
        })
        return readUpdateSpacePreview(
          {
            machines: async () => rows,
            // Keep the real host in the directory for operation-channel selection;
            // invisible machines are removed before any supervisor is probed.
            canSee: (id) => canSeeMachine(ctx.principal, id, ownership),
            target: (channel) => rollout.updates.target(channel),
            fleetChannel: await rollout.updates.fleetDefaultChannel(),
            placement: serverPlacementOf(ctx),
            check: async (machineId, target, fingerprint) => {
              const estimate = await rollout.machines.checkUpdateSpace(
                machineId,
                target,
                fingerprint,
              )
              if (machineUseDecision(ctx.principal, machineId, ownership) === 'granted')
                return estimate
              // SEE includes update health, not inventory paths, even for admins.
              // Keep the required wire field schema-valid with public volume labels;
              // freeform supervisor reasons can contain paths and stay private too.
              return {
                status: estimate.status,
                checkedAt: estimate.checkedAt,
                volumes: estimate.volumes.map((volume, index) => ({
                  ...volume,
                  path: `Volume ${index + 1}`,
                })),
              }
            },
          },
          input,
        )
      }),
    proposal: t.procedure.query(async ({ ctx }) => await releaseProposalFor(ctx)),
    approveProposal: plainUpdate('approveProposal'),
    fleet: t.procedure.query(async ({ ctx }) => {
      assertServerUpdatesHere(ctx)
      return await updateFleet(ctx)
    }),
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
