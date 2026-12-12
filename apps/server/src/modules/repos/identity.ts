/**
 * ONE IDENTITY RULE FOR A REPOSITORY ON A MACHINE (POD-1571, POD-8177).
 *
 * Where a logical repository already has a checkout on a machine: placement (a session or a
 * worktree moving to another machine, `sessions/workspace.ts`) and a registration a machine
 * command's end makes (`registerClonedRepo`) both ask it here. Fork it and the paths drift
 * apart again: a raw `repoId === repoId` made every UNIDENTIFIED checkout (null repoId) match
 * every other one. Rows only, so any server process can ask it.
 */
import { type MachineId, machinePathsEqual, type RepoId } from '@podium/model'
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

/**
 * Where a source repository ALREADY lives on another machine, or null (POD-1571), from the
 * repository rows. The lookup only, for the call sites that must not create anything: adding a
 * session to a started issue, and recreating its worktree, both need a repository that is
 * already there. Returning null on absence is the point: the caller then guards against the
 * source path and `requireMachineForRepo` still refuses, with its actionable message.
 */
export async function findRepoOnMachine(
  repos: Pick<SessionStore['repos'], 'listRepos'>,
  sourceRepoPath: string,
  targetMachineId: MachineId,
): Promise<string | null> {
  const source = (await repos.listRepos()).find((repo) =>
    machinePathsEqual(repo.path, sourceRepoPath),
  )
  if (!source) return null
  if (source.machineId === targetMachineId) return source.path
  return (await repoOnMachineByIdentity(repos, source, targetMachineId))?.path ?? null
}
