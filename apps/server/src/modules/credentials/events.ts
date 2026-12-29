/**
 * CREDENTIAL EVENTS — what happened to a credential, by whom, written to the
 * server's security trail (`settings_audit_events`, the one the admin audit reads).
 *
 * The input has no field that takes a secret, and the stored detail is built
 * field by field from the named inputs, never spread: a caller that smuggles an
 * extra property through a cast still stores only these fields.
 */

import type { CredentialId, MachineId, SessionId, UserId } from '@podium/model'
import type { SettingsAuditRepository } from '../../store/settings-audit'

export const CREDENTIAL_EVENT_KINDS = [
  'add',
  'rename',
  'renew',
  'remove',
  'share',
  'unshare',
  'deliver',
  'switch',
  'refuse',
  'attention',
  // A session started on the credential: one per start, never per turn (POD-8457).
  'use',
  // The vault's data key and every secret under it were deleted (POD-8457).
  'vaultReset',
] as const
export type CredentialEventKind = (typeof CREDENTIAL_EVENT_KINDS)[number]

/**
 * The server acting on its own, with no person behind the act: a member's
 * credentials removed because the member was removed, by whatever path
 * (POD-7594). Recorded as a system actor with no one on whose behalf.
 */
export interface SystemCredentialActor {
  /** `sandbox-git`: a machine that is nobody's sandbox asked for a git login (POD-9341). */
  system: 'membership' | 'sandbox-git'
}

export const MEMBERSHIP_ACTOR: SystemCredentialActor = { system: 'membership' }

/** An agent session acting for a member: it started a session on the credential. */
export interface AgentCredentialActor {
  agentSessionId: SessionId
  onBehalfOf: UserId
}

export interface CredentialEvent {
  kind: CredentialEventKind
  credentialId: CredentialId | null
  actorUserId: UserId | SystemCredentialActor | AgentCredentialActor
  sessionId?: SessionId
  machineId?: MachineId
  /** A short reason a person can read, e.g. a refusal code. Never a secret. */
  detail?: string
}

export interface CredentialEventDeps {
  settingsAudit: Pick<SettingsAuditRepository, 'append'>
}

export async function recordCredentialEvent(
  deps: CredentialEventDeps,
  i: CredentialEvent,
): Promise<void> {
  await deps.settingsAudit.append({
    command: `credentials.${i.kind}`,
    outcome: i.kind === 'refuse' ? 'refused' : 'applied',
    ...(typeof i.actorUserId === 'string'
      ? { actorKind: 'user' as const, actorId: i.actorUserId, onBehalfOf: i.actorUserId }
      : 'agentSessionId' in i.actorUserId
        ? {
            actorKind: 'agent' as const,
            actorId: `session:${i.actorUserId.agentSessionId}`,
            onBehalfOf: i.actorUserId.onBehalfOf,
          }
        : { actorKind: 'system' as const, actorId: i.actorUserId.system, onBehalfOf: null }),
    detail: {
      credentialId: i.credentialId,
      ...(i.sessionId === undefined ? {} : { sessionId: i.sessionId }),
      ...(i.machineId === undefined ? {} : { machineId: i.machineId }),
      ...(i.detail === undefined ? {} : { detail: i.detail }),
    },
    redactedPaths: [],
    createdAt: new Date().toISOString(),
  })
}
