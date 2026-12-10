/**
 * The two harness reads answered as machine queries (POD-8026): the Podium home's conversations
 * and Podium's recorded edits. The harness ACTIONS are machine commands (`commands.ts`).
 */
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { registerQueryKind } from '../machine-queries/kinds'

const NOT_AVAILABLE = {
  ok: false,
  error: 'This machine cannot manage harness installs. Update its Podium daemon.',
}

registerQueryKind(MACHINE_QUERY_KINDS.harnessHomeInfo, async (request, ctx) =>
  ctx.harnessInstalls
    ? await ctx.harnessInstalls.query('home-info', request.harness)
    : NOT_AVAILABLE,
)
registerQueryKind(MACHINE_QUERY_KINDS.harnessChanges, async (request, ctx) =>
  ctx.harnessInstalls ? await ctx.harnessInstalls.query('changes', request.harness) : NOT_AVAILABLE,
)
