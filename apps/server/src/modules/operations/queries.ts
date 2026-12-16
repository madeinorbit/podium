/**
 * THE OPERATION READS — `active` and `history` from the query table.
 *
 * `active` SERVES THE STORED BYTES, not a projection of them (P8): a server must
 * be able to hand an old bundle a field that bundle has never heard of, and a
 * bundle must be able to read a field its server did not invent. One state is
 * served as the kind's projection instead: a sealed handoff, which only a server
 * move makes, and only the process holding the update rollout projects it.
 *
 * Both reads answer from the `operations` table through the data composition's
 * store, so an api-only process serves them. Instance plans name fleet and
 * installation details; only admins read their stored payloads.
 */

import type { Operation } from '@podium/protocol'
import { z } from 'zod'
import type { FamilyState } from '../derived-family'
import { defineQuery } from '../query-table'
import { hasPersistedHandoff } from './engine'
import type { OperationRow } from './store'

/** The stored bytes, verbatim (P8), as the engine's `project` serves a row with
 *  nothing to project: null for a row this binary cannot read, the parsed object
 *  when the bytes are not JSON. */
function storedOperation(row: OperationRow): Operation | null {
  if (!row.operation) return null
  try {
    return JSON.parse(row.payload) as Operation
  } catch {
    return row.operation
  }
}

async function served(state: FamilyState, row: OperationRow): Promise<Operation | null> {
  if (row.operation && hasPersistedHandoff(row.operation) && state.updateRollout) {
    return await state.updateRollout.operations.engine.project(row)
  }
  return storedOperation(row)
}

const q = defineQuery<FamilyState>()

export const OPERATION_QUERIES = {
  /** The one live operation, or null. Null is the ordinary answer. */
  active: q(
    z.object({ group: z.string().max(4096).optional() }).optional(),
    async (state, input) => {
      if (state.principal.kind === 'system' || state.principal.capability.role !== 'admin')
        return null
      const operations = state.store.operations
      const row =
        input?.group !== undefined
          ? await operations.activeByGroup(input.group)
          : (await operations.active())[0]
      return row ? await served(state, row) : null
    },
  ),
  /** The audit trail that today does not exist: "did last night's update finish?" */
  history: q(
    z
      .object({
        kind: z.string().max(4096).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .optional(),
    async (state, input) => {
      if (state.principal.kind === 'system' || state.principal.capability.role !== 'admin')
        return []
      return (await state.store.operations.history(input?.kind, input?.limit)).map(
        (row) => JSON.parse(row.payload) as unknown,
      )
    },
  ),
} as const
