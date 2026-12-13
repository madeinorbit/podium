/** Read-only git operations and path ranking run on the machine that owns the checkout. */
import { MACHINE_QUERY_KINDS as K, type QueryParsedRequest } from '@podium/protocol'
import { answerGitState } from '../git-watch/probe'
import { registerQueryKind } from '../machine-queries/kinds'
import { PathIndex, rankPaths } from '../path-search'
import { localRepoOp } from '../repo-op-exec'
import { checkRepoOpRoot } from '../repo-root-check'

async function checkedRead(request: QueryParsedRequest<typeof K.gitRead>, signal: AbortSignal) {
  let cwd = request.cwd
  if (request.repoRoot !== undefined) {
    const checked = await checkRepoOpRoot({ ...request, repoRoot: request.repoRoot })
    if (!checked.ok) return { ok: false, output: checked.error }
    cwd = checked.cwd
  }
  return await localRepoOp(request.op, cwd, request.args, signal)
}

registerQueryKind(K.gitRead, (request, ctx) => checkedRead(request, ctx.signal))
registerQueryKind(K.gitState, (request, ctx) =>
  answerGitState(request, {
    repoOp: (op, cwd, args) =>
      localRepoOp(op as QueryParsedRequest<typeof K.gitRead>['op'], cwd, args, ctx.signal),
  }),
)

// A burst of typing reads ls-files once. No timer or background work while idle.
const paths = new PathIndex()
registerQueryKind(K.fileSearch, async (request, ctx) => {
  const listed = await paths.paths({ root: request.cwd }, () =>
    checkedRead({ ...request, op: 'lsFiles' }, ctx.signal),
  )
  return { paths: rankPaths(listed, request.query.trim(), request.limit).map((hit) => hit.path) }
})
