/** File search sends a small ranked answer; the checkout's path index stays on its machine. */
import type { MachineId } from '@podium/model'
import { askMachine, type MachineQueryApi } from './machine-queries'

export async function searchMachineFiles(
  api: MachineQueryApi,
  input: {
    root: string
    machineId?: MachineId
    query: string
    limit?: number
  },
): Promise<{ paths: string[] }> {
  // An unplaced view cannot pick a server host as its filesystem.
  if (input.machineId === undefined) return { paths: [] }
  const { MACHINE_QUERY_KINDS } = await import('@podium/protocol')
  return await askMachine(api, MACHINE_QUERY_KINDS.fileSearch, input.machineId, {
    cwd: input.root,
    query: input.query,
    ...(input.limit === undefined ? {} : { limit: input.limit }),
  })
}
