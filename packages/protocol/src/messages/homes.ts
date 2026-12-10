/**
 * HARNESS HOMES (credential management §10 "Homes"; epic plan Task 8).
 *
 * A home is a harness's configuration directory that holds one subscription
 * login on one machine. The daemon keeps Podium's homes under its state
 * directory, one per credential and harness, and a session on that credential
 * starts with the harness's directory variable (`CLAUDE_CONFIG_DIR`,
 * `CODEX_HOME`, `GROK_HOME`, `PI_CODING_AGENT_DIR`) pointed at it, or for
 * OpenCode its four XDG folder variables pointed inside it. The harness's own directory is the home Podium
 * did not create: {@link DEFAULT_HOME_ID}.
 *
 * Nothing in these messages is secret. A home holds a login, but the login
 * never crosses the wire: the server only asks for a home to exist. Removing a
 * home or a copied login file is a machine command (`home.remove`,
 * `login.remove`, POD-8075; `machine-commands.ts`).
 */

import { HOME_HARNESS_KINDS } from '@podium/model'
import { z } from 'zod'

/** The harness's own directory: not created, never removed by Podium. */
export const DEFAULT_HOME_ID = 'default'

/** The harnesses whose login lives in a directory Podium can move: by one
 *  variable, or by several folder variables together (OpenCode). */
export const HOME_HARNESSES = HOME_HARNESS_KINDS
export const HomeHarness = z.enum(HOME_HARNESSES)
export type HomeHarness = z.infer<typeof HomeHarness>

/**
 * A credential id as it may name a directory: `cred_` and then letters,
 * digits, `-` or `_`. Anything else (a `.`, a `/`) is refused, so a home can
 * never be made outside the homes directory.
 */
const CREDENTIAL_SEGMENT = /^cred_[A-Za-z0-9_-]{1,80}$/
export const HomeCredentialId = z.string().regex(CREDENTIAL_SEGMENT)

/** The home of `credentialId` for `harness`: `<credentialId>:<harness>`. */
export function homeIdFor(credentialId: string, harness: HomeHarness): string {
  if (!CREDENTIAL_SEGMENT.test(credentialId)) {
    throw new Error(`not a credential id a home can be named for: ${credentialId}`)
  }
  return `${credentialId}:${harness}`
}

/** The credential and harness a Podium home id names; null for `default` and
 *  for anything that is not a well-formed home id. */
export function parseHomeId(homeId: string): { credentialId: string; harness: HomeHarness } | null {
  const parts = homeId.split(':')
  if (parts.length !== 2) return null
  const [credentialId, harness] = parts as [string, string]
  if (!CREDENTIAL_SEGMENT.test(credentialId)) return null
  const parsed = HomeHarness.safeParse(harness)
  return parsed.success ? { credentialId, harness: parsed.data } : null
}

/**
 * THE PODIUM HOME (managed installs §4.3): one home per harness on a machine,
 * `<stateDir>/homes/podium/<harness>/`, where every credential Podium passes
 * in (an API key, a long-lived token, a plan token in a variable) runs once
 * the machine has a managed install of the harness. It belongs to no
 * credential, so it is never named by {@link parseHomeId}, never removed with
 * a credential, and never holds a login of its own.
 */
export const PODIUM_HOME_OWNER = 'podium'

/** The Podium home of `harness`: `podium:<harness>`. */
export function podiumHomeId(harness: HomeHarness): string {
  return `${PODIUM_HOME_OWNER}:${harness}`
}

/** The harness a Podium home id names; null for anything else. */
export function parsePodiumHomeId(homeId: string): HomeHarness | null {
  const parts = homeId.split(':')
  if (parts.length !== 2 || parts[0] !== PODIUM_HOME_OWNER) return null
  const parsed = HomeHarness.safeParse(parts[1])
  return parsed.success ? parsed.data : null
}

/** Server → daemon: make sure the home for this credential and harness exists. */
export const HomeEnsureRequestMessage = z.object({
  type: z.literal('homeEnsureRequest'),
  requestId: z.string(),
  credentialId: HomeCredentialId,
  harness: HomeHarness,
})
export type HomeEnsureRequestMessage = z.infer<typeof HomeEnsureRequestMessage>

/** `ok` with `homeId` and `created`, or not `ok` with `error`. One object, not
 *  a union: it is itself an arm of the daemon union. */
export const HomeEnsureResultMessage = z.object({
  type: z.literal('homeEnsureResult'),
  requestId: z.string(),
  ok: z.boolean(),
  homeId: z.string().optional(),
  /** False when the home already existed. */
  created: z.boolean().optional(),
  error: z.string().optional(),
})
export type HomeEnsureResultMessage = z.infer<typeof HomeEnsureResultMessage>
