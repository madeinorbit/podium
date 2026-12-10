/**
 * ADDING A SUBSCRIPTION BY SIGNING IN ON A MACHINE (credential management §6
 * way 2, §10 "Homes"; epic plan Task 9).
 *
 * The person picks a machine and a harness's login type. Podium makes a home
 * for the login on that machine and opens the vendor's own sign-in in a
 * terminal there, with the harness's directory variable pointed at the home:
 * `claude auth login` (a link, then a code pasted back) or
 * `codex login --device-auth` (a link and a one-time code). Podium never sees
 * the login: the home keeps it, and the machine's inventory reports only who
 * it is (`AgentInventory.logins`).
 *
 * The credential row is written when that report arrives, not before, so a
 * sign-in that is cancelled, fails or is abandoned leaves no credential, and
 * the home it made is removed again. A home is only ever made on a machine
 * the person holds custody of or sent the credential to (§8).
 *
 * The attempt is a saved row moved on by machine commands and the machine's
 * reports (POD-8117, `sign-in-attempts.ts`); this module holds what every
 * step shares: the refusal, the status a person reads, and the binding of a
 * home's reported login to a credential.
 *
 * WHO SIGNED IN DECIDES (review focus 5). The identity the home reports is
 * the one the credential gets. If the person signed in as an account they
 * already hold a credential for, the home is attached to that credential; if
 * they re-signed a credential with another account and hold none for it, that
 * credential now names the account that signed in. Either way the result
 * names the account, so the switch is shown, not hidden.
 */

import {
  CREDENTIAL_TYPES,
  type CredentialId,
  type CredentialTypeId,
  type Inventory,
  type MachineId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { type HomeHarness, homeIdFor } from '@podium/protocol'
import { CLIENT_REFUSAL, type RefusalCode } from '../../client-refusal'
import type { SessionStore } from '../../store'
import type { CredentialRecord } from '../../store/credentials'
import { ACCESS_REFUSAL_MESSAGES, type AccessRefusal } from './access'
import { recordCredentialEvent } from './events'
import { homeHarnessFor } from './home-removers'

export type SignInOutcome =
  /** A new credential for the account that signed in. */
  | 'new'
  /** The credential signed in again as the account it already named. */
  | 'same'
  /** The account already had a credential: the home now belongs to it. */
  | 'attached'
  /** The credential named another account; it now names the one that signed in. */
  | 'identity-changed'

export type SignInStatus =
  /** `terminalSessionId` once the home exists and the vendor's sign-in was started there. */
  | { state: 'waiting'; machineId: MachineId; terminalSessionId?: SessionId }
  | {
      state: 'signed-in'
      credentialId: CredentialId
      label: string
      email?: string
      outcome: SignInOutcome
      /** The account the credential named before, for `identity-changed`. */
      previousEmail?: string
    }
  | { state: 'failed'; reason: string }

/** A sign-in that cannot start; `refusal` when it is one of the closed list. */
export class SignInRefused extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    if (this.code === 'not-found') return 'NOT_FOUND'
    return this.refusal === 'machine-not-allowed' ? 'FORBIDDEN' : 'BAD_REQUEST'
  }
  override readonly name = 'SignInRefused'
  constructor(
    message: string,
    readonly refusal?: AccessRefusal,
    readonly code: 'not-found' | 'refused' = 'refused',
  ) {
    super(message)
  }
}

/** A refusal of the closed list, in its own words. */
export const refused = (refusal: AccessRefusal): SignInRefused =>
  new SignInRefused(ACCESS_REFUSAL_MESSAGES[refusal], refusal)

/** A login one home reports, with who it is. */
export interface ReportedHomeLogin {
  homeId: string
  identity: { fingerprint: string; email?: string }
}

/** The name a credential gets when the person gave none. */
export function defaultLabel(type: CredentialTypeId, email: string | undefined): string {
  return email ?? CREDENTIAL_TYPES[type].title
}

/** The login a machine's inventory reports for one home, when it has one with an identity. */
export function reportedLogin(
  inventory: Inventory | undefined,
  harness: HomeHarness,
  homeId: string,
): ReportedHomeLogin | undefined {
  const login = inventory?.agents
    .find((agent) => agent.kind === harness)
    ?.logins?.find((entry) => entry.homeId === homeId)
  if (login?.state !== 'in' || !login.identity?.fingerprint) return undefined
  return {
    homeId,
    identity: {
      fingerprint: login.identity.fingerprint,
      ...(login.identity.email ? { email: login.identity.email } : {}),
    },
  }
}

/**
 * Bind a home's reported login to a credential of `ownerUserId` (the rules in
 * the header), record the home placement, and say what happened. `existing`
 * is the credential the sign-in was for, if it already exists; `newId` is the
 * id a new credential gets (the home is named for it). The identity lookup and
 * binding share one workspace write transaction, including across processes.
 */
export async function bindHomeLogin(
  deps: {
    store: Pick<SessionStore, 'credentials' | 'machines' | 'settingsAudit' | 'transact'>
    now: () => number
  },
  i: {
    ownerUserId: UserId
    actorUserId: UserId
    type: CredentialTypeId
    machineId: MachineId
    login: ReportedHomeLogin
    newId: CredentialId
    existing?: CredentialId
    label?: string
  },
): Promise<BoundHomeLogin> {
  const { store } = deps
  const { fingerprint, email } = i.login.identity
  return await store.transact(async () => {
    const holder = await store.credentials.findByIdentity({
      ownerUserId: i.ownerUserId,
      type: i.type,
      fingerprint,
    })
    const target = i.existing ? await store.credentials.get(i.existing) : undefined
    const live = target && target.status !== 'revoked' ? target : undefined
    let credential: CredentialRecord
    let outcome: SignInOutcome
    let previousEmail: string | undefined
    if (holder) {
      credential = holder
      outcome = live && live.id === holder.id ? 'same' : 'attached'
    } else if (live) {
      previousEmail = live.identity.email
      await store.credentials.setIdentity(live.id, {
        ...live.identity,
        fingerprint,
        ...(email ? { email } : {}),
      })
      credential = { ...live, identity: { ...live.identity, fingerprint, email } }
      outcome = live.identity.fingerprint === undefined ? 'same' : 'identity-changed'
    } else {
      credential = await store.credentials.insert({
        id: i.newId,
        ownerUserId: i.ownerUserId,
        label: i.label?.trim() || defaultLabel(i.type, email),
        type: i.type,
        identity: { fingerprint, ...(email ? { email } : {}) },
      })
      outcome = 'new'
    }
    // One home per credential on a machine (§10): the home that just signed in
    // replaces one it had there, which the caller removes.
    const harness = homeHarnessFor(i.type)
    const before = (await store.credentials.listPlacements(credential.id)).find(
      (p) => p.kind === 'home' && p.machineId === i.machineId && p.state === 'present',
    )
    const beforeHome = before
      ? (before.homeId ?? (harness ? homeIdFor(credential.id, harness) : undefined))
      : undefined
    const replacedHomeId = beforeHome && beforeHome !== i.login.homeId ? beforeHome : undefined
    await store.credentials.recordPlacement({
      credentialId: credential.id,
      machineId: i.machineId,
      kind: 'home',
      homeId: i.login.homeId,
    })
    // The home the sign-in was for is now another credential's.
    if (live && live.id !== credential.id) {
      const theirs = (await store.credentials.listPlacements(live.id)).find(
        (p) => p.kind === 'home' && p.machineId === i.machineId && p.state !== 'removed',
      )
      if (theirs && (theirs.homeId ?? i.login.homeId) === i.login.homeId) {
        await store.credentials.setPlacementState(theirs, 'removed')
      }
    }
    if (credential.status !== 'ok') await store.credentials.setStatus(credential.id, 'ok')
    await store.credentials.markVerified(credential.id, new Date(deps.now()).toISOString())
    await recordCredentialEvent(store, {
      kind: outcome === 'new' ? 'add' : 'renew',
      credentialId: credential.id,
      actorUserId: i.actorUserId,
      machineId: i.machineId,
      detail: `signed in on a machine (${outcome})`,
    })
    return {
      state: 'signed-in',
      credentialId: credential.id,
      label: credential.label,
      ...(email ? { email } : {}),
      outcome,
      ...(outcome === 'identity-changed' && previousEmail ? { previousEmail } : {}),
      ...(replacedHomeId ? { replacedHomeId } : {}),
    }
  })
}

/** What binding a home's login did; `replacedHomeId` is a home the caller removes. */
export type BoundHomeLogin = Extract<SignInStatus, { state: 'signed-in' }> & {
  replacedHomeId?: string
}
