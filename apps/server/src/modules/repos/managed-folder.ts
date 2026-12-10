/**
 * THE MANAGED FOLDER OF A REPOSITORY ON ANOTHER MACHINE (POD-8082).
 *
 * A repository cloned onto a machine for a session (a start, a revival, a branch transfer, a
 * handoff) goes to `<home>/podium-repos/<name>-<suffix>` there. The server computes `name` and
 * `suffix` from the repository's row; the machine alone knows `<home>` and resolves it when it
 * runs the clone (`repo.clone`, `destination.managed`). One rule, so two clones of one repository
 * name the same folder: `name` is the repository's own name from its origin, with anything but
 * letters, digits, `.`, `_` and `-` replaced; `suffix` is the last 8 letters and digits of its id.
 */
import { repoNameFromOrigin } from '@podium/model'

export { MANAGED_CLONES_FOLDER } from '@podium/protocol/daemon'

export interface ManagedCloneFolder {
  readonly name: string
  readonly suffix: string
}

/** The managed folder of the repository whose row holds `originUrl` and `repoId`. */
export function managedCloneFolder(repo: {
  readonly originUrl: string
  readonly repoId: string
}): ManagedCloneFolder {
  const name =
    repoNameFromOrigin(repo.originUrl)?.replace(/[^a-zA-Z0-9._-]+/gu, '-') || 'repository'
  const suffix = repo.repoId.replace(/[^a-zA-Z0-9]+/gu, '').slice(-8) || 'checkout'
  return { name, suffix }
}
