import { type MachineId, PORTABLE_CREDENTIAL_HARNESS_KINDS, type UserId } from '@podium/model'
import { z } from 'zod'
import type { SessionStore } from '../../store'
import type { NativeLoginOptIn } from '../../store/native-logins'
import type { JobKindRef } from '../jobs/kinds'

/**
 * One wanted copy of a login: the owner's ticked login (harness and identity fingerprint), the
 * machine that holds it and the machine it goes to. Never the login file: that lives only in the
 * memory of the run that copies it.
 */
export const LoginCopyPayload = z.object({
  ownerUserId: z.string().min(1),
  harness: z.enum(PORTABLE_CREDENTIAL_HARNESS_KINDS),
  fingerprint: z.string().min(1).max(256),
  donorMachineId: z.string().min(1),
  targetMachineId: z.string().min(1),
  /** Replace the same account already on the target (a harness-error retry). */
  refresh: z.boolean().optional(),
})
export type LoginCopyPayload = z.infer<typeof LoginCopyPayload>

/**
 * COPIES ONE LOGIN TO ONE MACHINE (POD-8027): one row per (login, target machine), so two server
 * processes never copy the same login to the same machine at once. The trigger
 * (`LoginPropagationService`) schedules it due now; the handler is `login-copy-job.ts`.
 */
export const LOGIN_COPY: JobKindRef<LoginCopyPayload> = Object.freeze({
  kind: 'machines.login-copy',
  lane: 'worker',
  payload: LoginCopyPayload,
})

/** The row's key: the target machine and the login. */
export function loginCopyKey(
  payload: Pick<LoginCopyPayload, 'targetMachineId' | 'harness' | 'fingerprint'>,
): string {
  return `${payload.targetMachineId}:${payload.harness}:${payload.fingerprint}`
}

/** The owner's decided copy, for their Accounts hub. */
export async function recordTransfer(
  store: SessionStore,
  ownerUserId: UserId,
  choice: NativeLoginOptIn,
  machineId: MachineId,
  outcome: 'installed' | 'preserved',
  now: () => number,
): Promise<void> {
  await store.nativeLogins.recordTransfer(ownerUserId, {
    harness: choice.harness,
    fingerprint: choice.fingerprint,
    machineId,
    outcome,
    revision: choice.revision,
    at: new Date(now()).toISOString(),
  })
}
