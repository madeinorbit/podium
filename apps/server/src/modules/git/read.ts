/** Git reads in server workflows keep their existing failed-operation branch on a refusal. */
import type { MachineId } from '@podium/model'
import { type GitReadOp, MACHINE_QUERY_KINDS as K } from '@podium/protocol'
import type { MachineQueryService } from '../machine-queries'
import { MachineQueryRefused } from '../machine-queries/refusal'

export type GitReader = (
  op: GitReadOp,
  cwd: string,
  args?: Record<string, string>,
  machineId?: MachineId,
) => Promise<{ ok: boolean; output: string }>

export function createGitReader(
  queries: Pick<MachineQueryService, 'ask'>,
  resolve: (cwd: string) => Promise<MachineId>,
): GitReader {
  return async (op, cwd, args, machineId) => {
    try {
      return await queries.ask(K.gitRead, machineId ?? (await resolve(cwd)), {
        op,
        cwd,
        ...(args === undefined ? {} : { args }),
      })
    } catch (error) {
      if (!(error instanceof MachineQueryRefused)) throw error
      return { ok: false, output: error.message }
    }
  }
}

/** Resolve an unpinned checkout from saved placement, independent of this process's links. */
export async function resolveGitMachine(
  store: import('../../store').SessionStore,
  cwd: string,
): Promise<MachineId> {
  const { isMachinePathWithinRoot } = await import('@podium/model')
  const repos = await store.repos.listRepos()
  const direct = repos
    .filter((repo) => isMachinePathWithinRoot(repo.path, cwd))
    .map((repo) => repo.machineId)
  const matches = direct.length
    ? direct
    : (await store.checkouts.all())
        .filter((checkout) => isMachinePathWithinRoot(checkout.path, cwd))
        .map((checkout) => checkout.machineId)
  const machines = [...new Set(matches)]
  if (machines.length !== 1)
    throw new MachineQueryRefused(
      'invalid',
      machines.length
        ? 'Repository root is registered on several machines; specify machineId.'
        : 'Root is not a known repository path.',
    )
  return machines[0]!
}
