/**
 * A CLOUD SANDBOX'S LOGIN, NAMED (POD-9336; design record docs/design/cloud-sandboxes.md 3.7).
 *
 * One job row per (sandbox, harness): the login of that harness in the sandbox. A session's start
 * schedules it and waits for its end by name (`sessions.start_waits_on`); the row then stays and
 * brings the next access token before the last one ends. Never a token in it: only which account,
 * when it was copied and when its token ends.
 */
import { type AgentKind, type MachineId, PORTABLE_CREDENTIAL_HARNESS_KINDS } from '@podium/model'
import { z } from 'zod'
import type { JobKindRef } from '../jobs/kinds'

export const SandboxLoginPayload = z.object({
  ownerUserId: z.string().min(1),
  harness: z.enum(PORTABLE_CREDENTIAL_HARNESS_KINDS),
  targetMachineId: z.string().min(1),
  /** The account, for a harness whose login names one; absent: its API keys. */
  fingerprint: z.string().min(1).max(256).optional(),
  /** When the last copy landed (epoch ms); absent: none has. */
  copiedAt: z.number().int().optional(),
  /** When that copy's access token ends (epoch ms); absent: it does not. */
  expiresAt: z.number().int().optional(),
})
export type SandboxLoginPayload = z.infer<typeof SandboxLoginPayload>

export const SANDBOX_LOGIN: JobKindRef<SandboxLoginPayload> = Object.freeze({
  kind: 'machines.sandbox-login',
  lane: 'worker',
  payload: SandboxLoginPayload,
})

export const sandboxLoginKey = (machineId: MachineId, harness: AgentKind): string =>
  `${machineId}:${harness}`

/** A copy whose token ends sooner than this does not count: a start waits for the next one. */
export const SANDBOX_LOGIN_MIN_LEFT_MS = 10 * 60_000

/** What a start waits on, as its row names it: the copy, or the person's own sign-in. */
export type LoginWait = 'copy' | 'sign-in'

const PREFIX = { copy: 'login-copy:', 'sign-in': 'login-sign-in:' } as const

export const loginWaitId = (wait: LoginWait, machineId: MachineId, harness: AgentKind): string =>
  `${PREFIX[wait]}${sandboxLoginKey(machineId, harness)}`

/** The login wait an id names, or `undefined` for any other thing a start waits on. */
export function loginWaitOf(id: string | null | undefined): LoginWait | undefined {
  if (!id) return undefined
  if (id.startsWith(PREFIX.copy)) return 'copy'
  return id.startsWith(PREFIX['sign-in']) ? 'sign-in' : undefined
}
