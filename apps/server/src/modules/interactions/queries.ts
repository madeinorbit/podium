/**
 * THE INTERACTION READS — `list` (every open ask) and `forSession` (one
 * session's history, open and resolved).
 *
 * A query table rather than read contracts in `@podium/commands`, on the line
 * `modules/approvals/queries.ts` drew and POD-386/POD-735 both held: a
 * `CommandContract` requires a `visibility` class, a visibility class describes
 * WHAT A COMMAND WRITES, and a read writes nothing. Declaring one anyway would
 * put a false entry in the audit surface. Read contracts are POD-311's remaining
 * work.
 *
 * WHY `list` EXISTS AT ALL, given the feed carries the same rows: the feed is
 * for replicas, and the headless answering path has none. `podium interactions
 * list` runs on a machine with a tRPC client and no replica, and §4's whole
 * claim — "enumerable ... and answerable without attaching a terminal" —
 * requires an enumeration that does not presuppose a synced client.
 *
 * WHOSE ASKS (POD-8700): an ask belongs to its session, and sessions are private.
 * Both reads take the caller's reach from the builder and return only the asks of
 * sessions the caller owns — the rule the feed applies to the same rows. Another
 * member's session reads as one with no asks, the same as a session that does not
 * exist, so neither read is an existence oracle.
 */

import type { TransportTag } from '@podium/commands'
import { asSessionId } from '@podium/model'
import { interactionsForWire } from '@podium/protocol'
import { z } from 'zod'
import type { DerivedQueryOptions } from '../derived-family'
import type { InteractionService } from './service'

/** `trpc` and `cli`, matching the answer contract: the CLI's list and its answer
 *  have to be served on the same transport or the verb pair is unusable. */
const SERVED_ON: readonly TransportTag[] = ['trpc', 'cli']

export interface InteractionQuery<In extends z.ZodTypeAny, Out> {
  readonly input: In
  readonly exposure: readonly TransportTag[]
  readonly run: (
    service: InteractionService,
    input: z.infer<In>,
    options: DerivedQueryOptions,
  ) => Out
}

/** Preserves schema and return types through the object literal below — without
 *  it every entry widens and the web client loses `AppRouter` inference. */
const query = <In extends z.ZodTypeAny, Out>(
  input: In,
  run: (service: InteractionService, input: z.infer<In>, options: DerivedQueryOptions) => Out,
): InteractionQuery<In, Out> => ({ input, exposure: SERVED_ON, run })

const listInput = z.object({ sessionId: z.string().min(1).max(4096).optional() }).optional()

const forSessionInput = z.object({
  sessionId: z.string().min(1).max(4096),
  limit: z.number().int().positive().max(500).optional(),
})

export const INTERACTION_QUERIES = {
  /** Every OPEN ask of the caller's sessions, optionally narrowed to one session —
   *  the enumeration §4 promises, and the backing read for `podium interactions list`. */
  list: query(listInput, async (service, input, { reach }) => {
    if (!input?.sessionId) return interactionsForWire(await service.listOpenOwnedBy(reach.owner))
    const sessionId = asSessionId(input.sessionId)
    if (!(await reach.reaches(sessionId))) return interactionsForWire([])
    return interactionsForWire(await service.listOpen(sessionId))
  }),
  /** One of the caller's sessions' asks including resolved ones — the audit read. This
   *  is where "who answered, with what, and how it was delivered" lives; the feed
   *  deliberately carries only the open set. */
  forSession: query(forSessionInput, async (service, input, { reach }) => {
    const sessionId = asSessionId(input.sessionId)
    if (!(await reach.reaches(sessionId))) return interactionsForWire([])
    return interactionsForWire(await service.listForSession(sessionId, input.limit))
  }),
} as const

export type InteractionQueryName = keyof typeof INTERACTION_QUERIES

export const isInteractionQuery = (proc: string): proc is InteractionQueryName =>
  Object.hasOwn(INTERACTION_QUERIES, proc)

/** ADR 3 D3, default-closed, for the read half. */
export function isInteractionQueryExposedOn(proc: string, transport: TransportTag): boolean {
  if (!isInteractionQuery(proc)) return false
  return INTERACTION_QUERIES[proc].exposure.includes(transport)
}
