/** Git read authorization uses stored repository and checkout facts on any API process. */
import { machinePathsEqual, normalizeRepoPath } from '@podium/model'
import { MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import { inferRepoFromRoots } from '../../repo-registry'
import { defineQueryKind, type ForMachineContext, type MayAskInput } from '../machine-queries/kinds'
import { MachineQueryRefused } from '../machine-queries/refusal'

function forbidden(message: string): never {
  throw new MachineQueryRefused('forbidden', message)
}

async function repositoryRoot(cwd: string, ctx: ForMachineContext) {
  const registered = await ctx.store.repos.listRepoPaths(ctx.machineId)
  const repoRoot = inferRepoFromRoots(registered, cwd)
  if (repoRoot !== undefined) return { repoRoot }
  const worktrees = (await ctx.store.checkouts.ofMachine(ctx.machineId)).filter(
    (w) => w.kind === 'worktree',
  )
  const path = inferRepoFromRoots(
    worktrees.map((w) => w.path),
    cwd,
  )
  const worktree = worktrees.find(
    (w) => path !== undefined && machinePathsEqual(normalizeRepoPath(w.path), path),
  )
  const root =
    worktree &&
    registered.find((r) =>
      machinePathsEqual(normalizeRepoPath(r), normalizeRepoPath(worktree.root)),
    )
  if (!root || !worktree) forbidden('root is not a known repository path')
  return { repoRoot: root, worktreeRoot: worktree.path }
}

async function mayAskGitRead(
  input: MayAskInput<typeof K.gitRead> | MayAskInput<typeof K.fileSearch>,
) {
  if (!(await input.mayUseMachine(input.member, input.machineId))) forbidden('checkout not found')
  await repositoryRoot(input.request.cwd, input)
  if (
    'op' in input.request &&
    (input.request.op === 'commitFiles' || input.request.op === 'commitDiffFile')
  ) {
    if (!/^[0-9a-f]{7,40}$/.test(input.request.args?.sha ?? '')) {
      throw new MachineQueryRefused(
        'invalid',
        'A commit id must be 7 to 40 hexadecimal characters.',
      )
    }
  }
}

defineQueryKind({
  kind: K.gitRead,
  serverFields: ['repoRoot', 'worktreeRoot'],
  mayAsk: mayAskGitRead,
  forMachine: async (request, ctx) =>
    ctx.member === undefined
      ? request
      : { ...request, ...(await repositoryRoot(request.cwd, ctx)) },
})

defineQueryKind({ kind: K.gitState })

defineQueryKind({
  kind: K.fileSearch,
  serverFields: ['repoRoot', 'worktreeRoot'],
  mayAsk: mayAskGitRead,
  forMachine: async (request, ctx) => ({ ...request, ...(await repositoryRoot(request.cwd, ctx)) }),
})
