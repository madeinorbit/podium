/**
 * ONE PLACE A SANDBOX'S GIT LOGIN CAN COME FROM (POD-9341; docs/design/cloud-sandboxes.md 3.8).
 *
 * The server asks its sources in order and the first that has a login answers
 * (`service.ts`). A source decides only for the member it is given: who that is, and that the
 * asking machine is that member's live sandbox, is checked before and after it by the service.
 * It returns the login to its caller and keeps nothing.
 */
import type { CredentialId, UserId } from '@podium/model'

/** What git asked for, for whom. */
export interface GitLoginQuestion {
  readonly userId: UserId
  /** Lower case, with a port when the address has one. */
  readonly host: string
  /** The path as git sent it, without a leading slash; undefined when the caller named none. */
  readonly path: string | undefined
  /** `owner/name`: the path without `.git` and what follows it. */
  readonly repository: string | undefined
  /** The whole question's time is up. */
  readonly signal: AbortSignal
}

export interface GitLogin {
  readonly username: string
  readonly password: string
  /** Epoch ms, when the source knows. */
  readonly expiresAt?: number
}

export type GitSourceAnswer =
  | {
      readonly login: GitLogin
      /** The vault credential used, for the trail. */
      readonly credentialId?: CredentialId
      /** Which one, in a word a person can read (a machine's name); never a secret. */
      readonly from?: string
    }
  /** No login here. `hint`: a whole sentence on how this source could have one. */
  | { readonly none: true; readonly hint?: string }

export interface GitLoginSource {
  /** Names the source on the trail: `github-app`, `vault`, `machine`. */
  readonly id: string
  find(question: GitLoginQuestion): Promise<GitSourceAnswer>
}

/** Git hosts everyone knows; a login for any other must belong to a repository Podium knows. */
export const WELL_KNOWN_GIT_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'gitlab.com',
  'bitbucket.org',
  'codeberg.org',
  'dev.azure.com',
])

/** `owner/name` of a path git sends: `owner/name.git`, `owner/name.git/info/lfs`, `owner/name/`. */
export function repositoryOfPath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  const repository = path
    .replace(/^\/+/, '')
    .replace(/\/info\/lfs(?:\/.*)?$/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
  return repository === '' ? undefined : repository
}
