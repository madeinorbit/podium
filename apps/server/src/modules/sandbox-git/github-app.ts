/**
 * SOURCE 1: THE WORKSPACE'S GITHUB APP (POD-9341, issuer POD-8520). The hosted edition mints a
 * token for one repository, with the rights the member has on GitHub (`PodiumPlugin
 * .githubInstallation`). A self-hosted server has no issuer, and the source is skipped.
 */
import type { UserId, WorkspaceId } from '@podium/model'
import type { PodiumPlugin } from '../../plugins'
import type { GitLoginSource } from './source'

/** One workspace's issuer: a token for `repository` with `userId`'s rights, or why not. */
export type GithubInstallationIssue = (
  userId: UserId,
  repository: string,
) => Promise<{ readonly token: string; readonly expiresAt: number } | { readonly refusal: string }>

/** The first plugin with a GitHub App, bound to this workspace; undefined without one. */
export function githubInstallationOf(
  plugins: readonly PodiumPlugin[] | undefined,
  workspaceId: WorkspaceId,
): GithubInstallationIssue | undefined {
  const issuer = plugins?.find((plugin) => plugin.githubInstallation)?.githubInstallation
  if (issuer === undefined) return undefined
  return async (userId, repository) => await issuer.issue(workspaceId, userId, repository)
}

/** GitHub's own form of a repository name; anything else is not asked. */
const REPOSITORY = /^[A-Za-z0-9_-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/

export function githubAppSource(issue: GithubInstallationIssue): GitLoginSource {
  return {
    id: 'github-app',
    find: async ({ host, repository, userId }) => {
      if (host !== 'github.com' || repository === undefined || !REPOSITORY.test(repository)) {
        return { none: true }
      }
      const issued = await issue(userId, repository)
      if ('refusal' in issued) return { none: true, hint: issued.refusal }
      return {
        login: {
          username: 'x-access-token',
          password: issued.token,
          expiresAt: issued.expiresAt,
        },
      }
    },
  }
}
