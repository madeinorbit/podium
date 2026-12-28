import type { CommandPrincipal } from '../../command-principal'
import { machineVerbsFor, ownershipSnapshotFromMachines } from '../../machine-access'
import type { SessionStore } from '../../store'
import { storedMachineRows } from '../machine-queries/stored-access'

/**
 * The registered repositories this principal's person may work in: a registered root is a
 * manage-or-use fact about its machine, like a root in the checkout feed. Reads the machine and
 * grant snapshot once, rather than doing an access query per root.
 */
export async function readableRepos(
  store: SessionStore,
  principal: CommandPrincipal,
): Promise<Awaited<ReturnType<SessionStore['repos']['listRepos']>>> {
  const [repos, ownership] = await Promise.all([
    store.repos.listRepos(),
    ownershipSnapshotFromMachines(storedMachineRows(store)),
  ])
  return repos.filter((repo) => {
    const verbs = machineVerbsFor(principal, repo.machineId, ownership)
    return verbs.has('manage') || verbs.has('use')
  })
}
