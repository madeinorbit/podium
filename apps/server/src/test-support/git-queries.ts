/** Script only the query answers in a workflow test, keeping repository changes separate. */
import { probeGitState } from '@podium/model'
import { MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import { gitProbeTargetFromWire } from '@podium/protocol/daemon'
import { vi } from 'vitest'
import type { SessionRegistry } from '../live/relay'
import type { GitReader } from '../modules/git/read'

export function mockGitReadQueries(registry: SessionRegistry, read: GitReader) {
  const queries = registry.live.machineQueries
  const ask = queries.ask.bind(queries)
  return vi.spyOn(queries, 'ask').mockImplementation((async (kind, machineId, request, options) => {
    if (kind.kind === K.gitRead.kind) {
      const input = K.gitRead.request.parse(request)
      return await read(input.op, input.cwd, input.args, machineId)
    }
    if (kind.kind === K.gitState.kind) {
      const input = K.gitState.request.parse(request)
      const state = await probeGitState(
        { repoOp: (op, cwd, args) => read(op as never, cwd, args, machineId) },
        gitProbeTargetFromWire(input.target),
        input.now,
      )
      return { ok: true, state }
    }
    return await ask(kind, machineId, request, options)
  }) as typeof queries.ask)
}
