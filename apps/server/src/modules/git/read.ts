/** Git reads in server workflows keep their existing failed-operation branch on a refusal. */
import type { MachineId } from '@podium/model'
import { MACHINE_QUERY_KINDS as K, type GitReadOp } from '@podium/protocol'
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
