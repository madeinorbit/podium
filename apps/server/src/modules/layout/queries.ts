/**
 * THE LAYOUT READS — `get` from the query table.
 *
 * A table rather than a read contract: a `visibility` class describes what a
 * command WRITES and a read writes nothing. The live role gate is the same one
 * the writes use (`layoutAuthzFailure` over the caller's contract floor).
 */

import { layoutSetContract } from '@podium/commands'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import type { FamilyState } from '../derived-family'
import { defineQuery } from '../query-table'
import { layoutActor, layoutAuthzDepsOf, layoutAuthzFailure } from './authz'

const q = defineQuery<FamilyState>()
const noInput = z.object({}).passthrough().optional()

export const LAYOUT_QUERIES = {
  /** Bootstrap snapshot for the calling principal. */
  get: q(noInput, async (state) => {
    const name = layoutSetContract.name
    const deps = await layoutAuthzDepsOf(state)
    const refusal = layoutAuthzFailure(name, deps)
    if (refusal) throw refusal
    const actor = layoutActor(deps)
    if (actor === null) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `${name} writes on behalf of a user, and this principal has none`,
      })
    }
    return await state.services.layout.getSnapshot(actor)
  }),
} as const
