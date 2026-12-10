/**
 * ONE IDENTITY RULE FOR A REPOSITORY ON A MACHINE (POD-1571, POD-8177).
 *
 * Where a logical repository already has a checkout on a machine: placement (a session or a
 * worktree moving to another machine, `sessions/workspace.ts`) and a registration a machine
 * command's end makes (`registerClonedRepo`) both ask it here. Fork it and the paths drift
 * apart again: a raw `repoId === repoId` made every UNIDENTIFIED checkout (null repoId) match
 * every other one. Rows only, so any server process can ask it.
 */
import type { MachineId, RepoId } from '@podium/model'
import type { SessionStore } from '../../store'

/** The checkout of `repo`'s logical repository on `machineId`, or `undefined`. */
export async function repoOnMachineByIdentity(
  repos: Pick<SessionStore['repos'], 'listRepos'>,
  repo: { readonly repoId: RepoId | null },
  machineId: MachineId,
) {
  if (!repo.repoId) return undefined
  return (await repos.listRepos(machineId)).find((row) => row.repoId === repo.repoId)
}
