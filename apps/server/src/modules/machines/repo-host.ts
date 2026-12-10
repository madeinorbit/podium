/**
 * MAY THIS MACHINE HOLD A REPOSITORY AT THIS PATH, FROM ITS ROW ALONE (POD-2700, POD-7501,
 * POD-8177).
 *
 * The one structure check of every repository registration: a request's (`repos.add`, a clone
 * a person asked for, through `MachinesService.requireRepoHostStructure`) and a machine
 * command's end (`registerClonedRepo`, in any server process). Pure over the saved machine row,
 * so the two never drift: no listing, no link state, no in-memory daemon set. Liveness is not
 * judged here; whatever ACTS on the repository still asks the live check.
 */
import {
  HOST_REPOS,
  isMachinePathForOs,
  machineRejectionMessage,
  structuralEligibility,
} from '@podium/model'
import type { MachineRecord } from '../../store/types'

/** What the check reads of a machine row. */
export type RepoHostMachine = Pick<
  MachineRecord,
  'id' | 'name' | 'revokedAt' | 'supersededBy' | 'serviceAssignment' | 'inventory'
>

/**
 * Why `machine` may not hold a repository at `repoPath` (a normalized absolute path, or none to
 * judge the machine alone), as the sentence a person reads; `undefined` when it may. A revoked
 * machine is a denied one, as the machine listing reads it.
 */
export function repoHostRefusal(machine: RepoHostMachine, repoPath?: string): string | undefined {
  const rejection = structuralEligibility(
    {
      id: machine.id,
      name: machine.name,
      online: false,
      revokedAt: machine.revokedAt,
      supersededBy: machine.supersededBy ?? null,
      serviceAssignment: machine.serviceAssignment,
      ...(machine.revokedAt ? { use: 'denied' as const } : {}),
    },
    HOST_REPOS,
  )
  if (rejection !== undefined) {
    return machineRejectionMessage(machine.name, rejection, 'host repositories')
  }
  // POD-7501: the path helpers take a path's syntax from its spelling. A POSIX spelling on a
  // Windows machine keeps `\` literal in every server check while the machine treats it as a
  // separator, so `x\..\..` would pass them as one name. A machine that has not reported its OS
  // yet is not judged here; the daemon's realpath check still holds the root inside the
  // repository.
  const os = machine.inventory?.os
  if (repoPath !== undefined && os !== undefined && !isMachinePathForOs(repoPath, os)) {
    return os === 'win32'
      ? `repo path must be a Windows path (C:\\… or \\\\server\\share\\…) on ${machine.name}: ${repoPath}`
      : `repo path must be a POSIX path starting with / on ${machine.name}: ${repoPath}`
  }
  return undefined
}
