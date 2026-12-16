import type { z } from 'zod'
import { derivedFamilyProcedures } from '../derived-family'
import { plainRoute } from '../write-routes/plain'
import type { ActionDispatchResult, CancelResult } from './engine'
import type { operationCommands } from './plain-family'
import { OPERATION_QUERIES } from './queries'

type OperationRefInput = z.input<typeof operationCommands.defs.cancel.input>
type OperationActionInput = z.input<typeof operationCommands.defs.action.input>

/**
 * The operation surface (POD-2097, spec §3.0/§3.7). Five procedures: `active`
 * and `history` from the query table, and the three writes from the plain path.
 */
export function operationProcedures() {
  return {
    ...derivedFamilyProcedures({
      family: 'operations',
      service: (state) => state,
      queries: OPERATION_QUERIES,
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
