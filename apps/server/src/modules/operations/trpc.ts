import type { Operation } from '@podium/protocol'
import { z } from 'zod'
import { type Context, t } from '../../trpc'
import { familyState } from '../derived-family'
import { plainRoute } from '../write-routes/plain'
import { type ActionDispatchResult, type CancelResult, hasPersistedHandoff } from './engine'
import type { operationCommands } from './plain-family'
import type { OperationRow } from './store'

/**
 * The stored bytes, verbatim (P8), as the engine's `project` serves a row with nothing to
 * project: null for a row this binary cannot read, the parsed object when the bytes are not JSON.
 */
function storedOperation(row: OperationRow): Operation | null {
  if (!row.operation) return null
  try {
    return JSON.parse(row.payload) as Operation
  } catch {
    return row.operation
  }
}

type OperationRefInput = z.input<typeof operationCommands.defs.cancel.input>
type OperationActionInput = z.input<typeof operationCommands.defs.action.input>

/**
 * The operation surface (POD-2097, spec §3.0/§3.7). Three procedures, and the
 * first two are the whole of what a renderer needs.
 *
 * `active` SERVES THE STORED BYTES, not a projection of them. Two reasons, and
 * both are the frozen contract (P8): a server must be able to hand an old
 * bundle a field that bundle has never heard of, and a bundle must be able to
 * read a field its server did not invent. Anything this file re-shaped on the
 * way out would be a second definition of the contract, in the one place where
 * the two ends are guaranteed to be different builds — the web bundle is
 * swapped during the operation it is rendering.
 */

/**
 * THE ROWS, IN ANY PROCESS (POD-8127). Both reads answer from the `operations` table through the
 * data composition's store, so an api-only process serves them. One state is served as the
 * kind's projection instead of its bytes: a sealed handoff, which only a server move makes. A
 * server move runs only on the single-process self-hosted server (POD-8160), whose update
 * rollout (`Context.updateRollout`, POD-8190) holds the engine that projects it.
 */
async function served(ctx: Context, row: OperationRow): Promise<Operation | null> {
  if (row.operation && hasPersistedHandoff(row.operation) && ctx.updateRollout) {
    return await ctx.updateRollout.operations.engine.project(row)
  }
  return storedOperation(row)
}

export function operationProcedures() {
  return {
    /** The one live operation, or null. Null is the ordinary answer. */
    active: t.procedure
      .input(z.object({ group: z.string().max(4096).optional() }).optional())
      .query(async ({ ctx, input }) => {
        // Instance plans contain fleet and installation details. They have no
        // per-member projection; only admins may read their stored payloads.
        if (ctx.principal.kind === 'system' || ctx.principal.capability.role !== 'admin')
          return null
        const operations = familyState(ctx).store.operations
        const row =
          input?.group !== undefined
            ? await operations.activeByGroup(input.group)
            : (await operations.active())[0]
        return row ? await served(ctx, row) : null
      }),

    /** The audit trail that today does not exist: "did last night's update finish?" */
    history: t.procedure
      .input(
        z
          .object({
            kind: z.string().max(4096).optional(),
            limit: z.number().int().min(1).max(100).optional(),
          })
          .optional(),
      )
      .query(async ({ ctx, input }) => {
        if (ctx.principal.kind === 'system' || ctx.principal.capability.role !== 'admin') return []
        return (await familyState(ctx).store.operations.history(input?.kind, input?.limit)).map(
          (row) => JSON.parse(row.payload) as unknown,
        )
      }),

    /**
     * Cancel, when the step in flight says it is safe to (§3.2). A refusal is a
     * RETURNED VALUE rather than an error: "this can't be canceled now, it will
     * finish or fail" is a sentence the panel renders, not an exception it
     * catches.
     */
    cancel: plainRoute<OperationRefInput, CancelResult>('operations.cancel'),

    settleAsk: plainRoute<OperationActionInput, ActionDispatchResult>('operations.settleAsk'),

    action: plainRoute<OperationActionInput, ActionDispatchResult>('operations.action'),
  }
}
