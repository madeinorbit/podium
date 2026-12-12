/** File search sends a small ranked answer; the checkout's path index stays on its machine. */
import type { MachineId } from '@podium/model'
import { askMachine, isMachineQueryError, type MachineQueryApi } from './machine-queries'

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
  try {
    return await askMachine(api, MACHINE_QUERY_KINDS.fileSearch, input.machineId, {
      cwd: input.root,
      query: input.query,
      ...(input.limit === undefined ? {} : { limit: input.limit }),
    })
  } catch (error) {
    // An unreadable checkout has always offered no completions. Invalid roots and a
    // disconnected client app keep their existing error branch in the file tree.
    if (
      isMachineQueryError(error) &&
      ([
        'machine-offline',
        'machine-too-old',
        'unknown-kind',
        'busy',
        'workspace-rate-limited',
        'timeout',
        'link-lost',
        'cancelled',
        'result-too-large',
        'failed',
      ].includes(error.reason) ||
        (error.reason === 'forbidden' && error.message === 'checkout not found'))
    )
      return { paths: [] }
    throw error
  }
}
