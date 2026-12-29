import { boundedArray, PORTABLE_CREDENTIAL_HARNESS_KINDS } from '@podium/model'
import { z } from 'zod'

/** The peer enforces the expected native login identity at export AND install,
 * including preservation of different expired/unknown logins. Old peers may
 * ignore additive fields, so they must not receive an identity-bound transfer. */
export const CAP_CREDENTIAL_IDENTITY_GUARD = 'credential.identity-guard.v1'

/**
 * Native single-user CLI logins Podium can explicitly copy to another owned machine.
 *
 * Derived from {@link PORTABLE_CREDENTIAL_HARNESS_KINDS}: the harness members
 * come from the closed set, and `'claude-code-state'` — a bundle name, not a
 * harness — stays local here. Same members, same order, same wire.
 */
export const PortableCredentialKind = z.enum([
  PORTABLE_CREDENTIAL_HARNESS_KINDS[0],
  'claude-code-state',
  ...PORTABLE_CREDENTIAL_HARNESS_KINDS.slice(1),
] as const)
export type PortableCredentialKind = z.infer<typeof PortableCredentialKind>

// A native auth file is tiny in practice. The hard cap bounds both websocket
// memory and disk writes if a compromised daemon sends hostile input.
export const PortableCredentialBundle = z.object({
  kind: PortableCredentialKind,
  contentBase64: z.string().max(1_500_000),
})
export type PortableCredentialBundle = z.infer<typeof PortableCredentialBundle>

/**
 * WHAT A LOGIN COPY ASKS A MACHINE (POD-8027): the two secret machine query kinds
 * `login.export` and `login.install` (`MACHINE_QUERY_KINDS` in `./machine-queries`)
 * carry these. Every copy is guarded by the login's identity: the donor exports
 * only the account named by `expectedFingerprint`, and a target holding a login of
 * a different or unknown identity keeps it and lists the kind under `preserved`.
 */
export const LoginExportRequest = z.object({
  kinds: boundedArray(PortableCredentialKind, PortableCredentialKind.options.length),
  /** The identity fingerprint of the login the server means to copy (POD-6301). */
  expectedFingerprint: z.string().min(1).max(256).optional(),
})
export const LoginExportAnswer = z.object({
  bundles: boundedArray(PortableCredentialBundle, PortableCredentialKind.options.length),
  unavailable: boundedArray(PortableCredentialKind, PortableCredentialKind.options.length),
})
export type LoginExportAnswer = z.infer<typeof LoginExportAnswer>

export const LoginInstallRequest = z.object({
  bundles: boundedArray(PortableCredentialBundle, PortableCredentialKind.options.length),
  /** The identity fingerprint of the login being installed (POD-6301). */
  expectedFingerprint: z.string().min(1).max(256).optional(),
})
export const LoginInstallAnswer = z.object({
  installed: boundedArray(PortableCredentialKind, PortableCredentialKind.options.length),
  failed: boundedArray(PortableCredentialKind, PortableCredentialKind.options.length),
  /** Not installed because the destination holds a different login, which stays. */
  preserved: boundedArray(PortableCredentialKind, PortableCredentialKind.options.length).optional(),
})
export type LoginInstallAnswer = z.infer<typeof LoginInstallAnswer>

/**
 * A PERSON'S LOGIN FOR THEIR CLOUD SANDBOX (POD-9336): the two secret machine query kinds
 * `login.sandbox-export` and `login.sandbox-install`. The copy never holds a refresh token, so a
 * sandbox cannot sign the person's machine out. They are kinds of their own, not a flag on
 * `login.export`: a daemon that does not know the rule does not know the kind, and exports
 * nothing.
 */
export const SandboxLoginBundle = z.object({
  kind: PortableCredentialKind,
  contentBase64: z.string().max(1_500_000),
  /** Which account it is, for a harness that keeps that in a second file. */
  accountBase64: z.string().max(10_000).optional(),
  /** When the access token ends (epoch ms); absent: it does not. */
  expiresAt: z.number().int().positive().optional(),
})
export type SandboxLoginBundle = z.infer<typeof SandboxLoginBundle>

export const SandboxLoginExportRequest = z.object({
  kind: PortableCredentialKind,
  /** The account meant, for a harness whose login names one. */
  expectedFingerprint: z.string().min(1).max(256).optional(),
  /** A home Podium made on that machine; absent: the machine's own login. */
  homeId: z.string().min(1).max(256).optional(),
})
export const SandboxLoginExportAnswer = z.object({
  bundle: SandboxLoginBundle.optional(),
  /** Why there is no bundle. */
  unavailable: z.enum(['no-login', 'expired', 'nothing-to-copy']).optional(),
})
export type SandboxLoginExportAnswer = z.infer<typeof SandboxLoginExportAnswer>

export const SandboxLoginInstallRequest = z.object({ bundle: SandboxLoginBundle })
export const SandboxLoginInstallAnswer = z.object({
  installed: z.literal(true).optional(),
  /** Not installed: somebody signed in inside the sandbox, and that login stays. */
  preserved: z.literal(true).optional(),
})
export type SandboxLoginInstallAnswer = z.infer<typeof SandboxLoginInstallAnswer>
