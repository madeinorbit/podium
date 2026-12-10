/**
 * One credential for a reported account fingerprint (POD-8111). Production runs both
 * writers in the machine inventory listener. These store-only triggers exercise its
 * identity decision without opening sign-in terminals or holding a machine link.
 */

import { asCredentialId, asMachineId, asUserId, type Inventory, type UserId } from '@podium/model'
import { type FoundLoginsDeps, recordFoundLogins } from '../modules/credentials/found-logins'
import { bindHomeLogin } from '../modules/credentials/sign-in'
import type { SessionStore } from '../store'
import type { EffectOnceScenario } from './effect-once-scenarios'

export const CREDENTIAL_IDENTITY_MACHINE = asMachineId('machine:credential-identity')
export const CREDENTIAL_IDENTITY_ID = asCredentialId('cred_81110000-0000-4000-8000-000000000001')
export const CREDENTIAL_IDENTITY_FINGERPRINT = 'fp-FAKE-credential-identity'
export const CREDENTIAL_IDENTITY_TYPE = 'anthropic.claude-login'
export const CREDENTIAL_IDENTITY_HOME = `${CREDENTIAL_IDENTITY_ID}:claude-code`
export const CREDENTIAL_IDENTITY_LOGIN = {
  fingerprint: CREDENTIAL_IDENTITY_FINGERPRINT,
  email: 'person@example.com',
}

/** One report of the account in the harness's default home. */
export const CREDENTIAL_IDENTITY_REPORT = {
  os: 'linux',
  arch: 'x64',
  tools: [],
  agents: [
    {
      kind: 'claude-code',
      installed: true,
      login: { state: 'in', identity: CREDENTIAL_IDENTITY_LOGIN },
      logins: [{ homeId: 'default', state: 'in', identity: CREDENTIAL_IDENTITY_LOGIN }],
    },
  ],
} as Inventory

export function credentialIdentityDeps(store: FoundLoginsDeps['store']): FoundLoginsDeps {
  return { store, now: Date.now, isWaitingFor: () => false }
}

/** A machine whose custodian owns both reports. */
export async function seedCredentialIdentity(store: SessionStore, owner: UserId): Promise<void> {
  await store.machines.upsertMachine({
    id: CREDENTIAL_IDENTITY_MACHINE,
    name: 'Credential identity',
    hostname: 'machine.example.invalid',
    tokenHash: 'not-a-real-token',
    ownerUserId: owner,
  })
}

/** A sign-in finished by the same inventory, binding its Podium home. */
export async function bindCredentialIdentity(deps: FoundLoginsDeps) {
  const owner = await deps.store.machines.custodian(CREDENTIAL_IDENTITY_MACHINE)
  if (!owner) throw new Error('the credential identity fixture needs a custodian')
  return await bindHomeLogin(deps, {
    ownerUserId: owner,
    actorUserId: owner,
    type: CREDENTIAL_IDENTITY_TYPE,
    machineId: CREDENTIAL_IDENTITY_MACHINE,
    login: { homeId: CREDENTIAL_IDENTITY_HOME, identity: CREDENTIAL_IDENTITY_LOGIN },
    newId: CREDENTIAL_IDENTITY_ID,
  })
}

export async function findCredentialIdentity(deps: FoundLoginsDeps) {
  return await recordFoundLogins(deps, CREDENTIAL_IDENTITY_MACHINE, CREDENTIAL_IDENTITY_REPORT)
}

/** Count the saved rows for fingerprint F, never a service's memory. */
export async function credentialIdentityRows(store: FoundLoginsDeps['store']) {
  const owner = await store.machines.custodian(CREDENTIAL_IDENTITY_MACHINE)
  if (!owner) throw new Error('the credential identity fixture needs a custodian')
  return (await store.credentials.listVisibleTo(owner)).filter(
    (row) =>
      row.type === CREDENTIAL_IDENTITY_TYPE &&
      row.identity.fingerprint === CREDENTIAL_IDENTITY_FINGERPRINT,
  )
}

const seed: EffectOnceScenario['seed'] = async (registry) => {
  const owner = await registry.sessionStore.users.earliestAdmin()
  if (!owner) throw new Error('the credential identity fixture needs an administrator')
  await seedCredentialIdentity(registry.sessionStore, asUserId(owner.id))
}

export const CREDENTIAL_IDENTITY_SCENARIOS: Readonly<Record<string, EffectOnceScenario>> = {
  'credentials.found-login': {
    seed,
    trigger: async (registry) =>
      await findCredentialIdentity(credentialIdentityDeps(registry.sessionStore)),
    count: async (registry) => (await credentialIdentityRows(registry.sessionStore)).length,
  },
  'credentials.home-login': {
    seed,
    trigger: async (registry) => {
      const deps = credentialIdentityDeps(registry.sessionStore)
      return await Promise.all([bindCredentialIdentity(deps), findCredentialIdentity(deps)])
    },
    count: async (registry) => (await credentialIdentityRows(registry.sessionStore)).length,
  },
}
