import type { MachineId } from '@podium/model'
import type { SessionStore } from '../../store'

/** Registered repositories and their last reported worktrees on this machine. Never client paths. */
export async function memoryBreakdownRoots(
  store: Pick<SessionStore, 'repos' | 'checkouts'>,
  machineId: MachineId,
): Promise<string[]> {
  const roots = await store.repos.listRepoPaths(machineId)
  const registered = new Set(roots)
  const checkouts = await store.checkouts.ofMachine(machineId)
  return [
    ...new Set([
      ...roots,
      ...checkouts.filter((row) => registered.has(row.root)).map((row) => row.path),
    ]),
  ]
}
