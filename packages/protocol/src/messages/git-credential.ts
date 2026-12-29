/**
 * GIT AND GH IN A CLOUD SANDBOX (POD-9341; design record docs/design/cloud-sandboxes.md 3.8).
 *
 * A sandbox stores no git login. When git needs one there, `podium git-credential` asks the
 * daemon over a socket only its own user can open, and the daemon asks the server with
 * `gitCredentialRequest`. The server answers from the first source of the sandbox's member that
 * works. The answer goes to git on stdout: never to a disk, a row, a command file or a log.
 *
 * Daemon to server, each a server call answered once (never saved, asked again after a reconnect):
 * - `gitCredentialRequest` → `gitCredential`: a login for one https address, or a sentence.
 *   Carries a secret: logged by type only.
 * - `gitIdentityRequest` → `gitIdentity`: the name and address the member's commits carry.
 *
 * Server to a donor daemon (a member's own machine), as machine queries (`machine-queries.ts`):
 * - `git.credential.export`, secret: the machine's own git login for one address;
 * - `git.identity`: the machine's own `user.name` and `user.email`.
 *
 * Only a machine with a `cloud_machines` row is answered. The machine is the link's, never a field.
 */
import { z } from 'zod'

/** Both sides speak the frames above; a donor that has it also answers the two queries. */
export const CAP_GIT_CREDENTIAL_V1 = 'git.credential.v1' as const

/** The machine setting that makes a daemon set up git for a sandbox. */
export const SANDBOX_GIT_SETTING_KEY = 'sandbox-git' as const
/** The setting names no secret and no person: the daemon asks for the identity itself. */
export const SandboxGitSetting = z.object({ helper: z.literal(true) })
export type SandboxGitSetting = z.infer<typeof SandboxGitSetting>

/**
 * A host and a path exactly as git's credential protocol may carry them. The protocol is lines of
 * `key=value`, so a line break in a value would let an address add an attribute of its own; no
 * control character, space or user part is accepted.
 */
export const GitCredentialHost = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?$/u, 'not a host')
export const GitCredentialPath = z
  .string()
  .max(1024)
  .regex(/^[^\p{Cc}\s?#]*$/u, 'not a repository path')

/** What git asks for. `https` only: a login is never sent over a plain connection. */
export const GitCredentialAsk = z.object({
  protocol: z.literal('https'),
  host: GitCredentialHost,
  /** `owner/name.git`; absent when the caller does not know the repository. */
  path: GitCredentialPath.optional(),
})
export type GitCredentialAsk = z.infer<typeof GitCredentialAsk>

/** A user name or password git can be given: one line. */
const CredentialLine = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\r\n\0]*$/u, 'more than one line')

const RequestId = z.string().min(1).max(128)

/** daemon → server: a login for this address. */
export const GitCredentialRequestMessage = z.object({
  type: z.literal('gitCredentialRequest'),
  requestId: RequestId,
  ask: GitCredentialAsk,
})
export type GitCredentialRequestMessage = z.infer<typeof GitCredentialRequestMessage>

/** server → daemon: the login, or the sentence a person reads. Carries a secret. */
export const GitCredentialMessage = z.object({
  type: z.literal('gitCredential'),
  requestId: RequestId,
  ok: z.boolean(),
  username: CredentialLine.optional(),
  password: CredentialLine.optional(),
  /** When the login stops working, epoch ms, when the source says so. */
  expiresAt: z.number().int().nonnegative().optional(),
  reason: z.string().max(2000).optional(),
})
export type GitCredentialMessage = z.infer<typeof GitCredentialMessage>

/** daemon → server: who the commits in this sandbox are by. */
export const GitIdentityRequestMessage = z.object({
  type: z.literal('gitIdentityRequest'),
  requestId: RequestId,
})
export type GitIdentityRequestMessage = z.infer<typeof GitIdentityRequestMessage>

/** One line of a git identity, without the characters git itself strips or refuses. */
export const GitIdentityLine = z
  .string()
  .min(1)
  .max(320)
  .regex(/^[^\p{Cc}<>]*$/u, 'not a git identity')

/** server → daemon: the member's commit identity. `machine`: read from their own git setup. */
export const GitIdentityMessage = z.object({
  type: z.literal('gitIdentity'),
  requestId: RequestId,
  ok: z.boolean(),
  name: GitIdentityLine.optional(),
  email: GitIdentityLine.optional(),
  source: z.enum(['machine', 'account']).optional(),
  reason: z.string().max(2000).optional(),
})
export type GitIdentityMessage = z.infer<typeof GitIdentityMessage>

/** `git.credential.export`: the donor's own login for the address, or `found: false`. */
export const GitCredentialExportAnswer = z.object({
  found: z.boolean(),
  username: CredentialLine.optional(),
  password: CredentialLine.optional(),
})
export type GitCredentialExportAnswer = z.infer<typeof GitCredentialExportAnswer>

/** `git.identity`: the donor's global git identity; a part it has not set is absent. */
export const GitIdentityAnswer = z.object({
  name: GitIdentityLine.optional(),
  email: GitIdentityLine.optional(),
})
export type GitIdentityAnswer = z.infer<typeof GitIdentityAnswer>
