/**
 * JUDGE A RUNNING SESSION'S CREDENTIAL AGAIN, FROM THE DATABASE (POD-7591, POD-7594, POD-7880).
 *
 * As a launch would judge it, from the durable row: no secret is read and nothing is delivered.
 * The credential is the one a revival reads, a headless session's or an old account's included;
 * the driver is the one a revival would ask for, and none for a headless turn. A refusal is
 * recorded on the trail by the resolver. A session on no credential is `ok`, and so is an old
 * account whose key is gone: it names no credential to stop it by.
 *
 * Reads only the store, so a background worker with no session runtime judges as the process
 * holding the session would.
 */
import type { AgentKind, CredentialId } from '@podium/model'
import { driverFamilyForId } from '../../harness-manifest'
import type { SessionStore } from '../../store'
import type { SessionRow } from '../../store/types'
import { storedCredentialOf } from '../sessions/launch-config'
import { type AccessRefusal, resolveSessionAccess } from './access'

export type SessionJudgment =
  | { readonly ok: true }
  | { readonly ok: false; readonly refusal: AccessRefusal; readonly credentialId: CredentialId }

export async function judgeSessionAccess(
  store: SessionStore,
  row: Pick<
    SessionRow,
    | 'id'
    | 'ownerUserId'
    | 'agentKind'
    | 'credentialId'
    | 'accountId'
    | 'machineId'
    | 'headless'
    | 'selectedDriverId'
    | 'requestedDriverId'
  >,
): Promise<SessionJudgment> {
  if (!row.ownerUserId) return { ok: true }
  const harness = row.agentKind as AgentKind
  const stored = await storedCredentialOf(store, {
    harness,
    ...(row.credentialId ? { credentialId: row.credentialId } : {}),
    ...(row.accountId ? { accountId: row.accountId } : {}),
    ownerUserId: row.ownerUserId,
    machineId: row.machineId,
    sessionId: row.id,
  })
  if (!stored.ok || stored.credentialId === null) return { ok: true }
  const selected = row.selectedDriverId ?? undefined
  const driverId = row.headless
    ? undefined
    : (row.requestedDriverId ??
      (selected && driverFamilyForId(selected) === 'server' ? selected : undefined))
  const access = await resolveSessionAccess(store, {
    harness,
    ...(driverId ? { driverId } : {}),
    credentialId: stored.credentialId,
    actingUserId: row.ownerUserId,
    machineId: row.machineId,
    sessionId: row.id,
  })
  return access.ok
    ? { ok: true }
    : { ok: false, refusal: access.refusal, credentialId: stored.credentialId }
}
