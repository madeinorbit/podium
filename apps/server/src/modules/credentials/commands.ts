/**
 * THE CREDENTIAL COMMANDS (credential management §6, §8, §12; epic Task 4).
 *
 * A person adds their own keys and tokens, and the owner or a holder of `manage`
 * renames, renews, removes and shares them, and allows them on machines the owner
 * does not look after. Every command is a person's: the target check refuses an
 * agent session, whoever it acts for. A credential the caller may not use answers
 * as one that does not exist; one the caller may only use answers that they may
 * not change it. Being an admin counts for nothing here.
 *
 * The secret goes into the vault and nowhere else: results return ids, events
 * name the credential, and identity holds a fingerprint and a mask.
 */

import {
  type AnyCommandContract,
  CREDENTIAL_CONTRACT_NAMES,
  CREDENTIAL_CONTRACTS,
  CREDENTIAL_MACHINE_DISCLOSURE,
  CREDENTIAL_SHARE_DISCLOSURE,
  CREDENTIAL_SHARE_WARNING,
  type CredentialContractName,
  type CredentialGrantee,
  registryClassificationErrors,
  type TransportTag,
} from '@podium/commands'
import {
  ALL_MEMBERS_GRANTEE,
  asCredentialId,
  CREDENTIAL_TYPES,
  type CredentialId,
  type CredentialTypeId,
  isCredentialTypeId,
  type MachineId,
  type UserId,
} from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { z } from 'zod'
import type { SessionStore } from '../../store'
import { type CredentialRecord, newCredentialId } from '../../store/credentials'
import type { GrantRow } from '../../store/grants'
import type { PlainTargetCheck } from '../plain-command/entry'
import { SignInRefused } from './chatgpt-plan/authorize'
import type { ChatgptPlanKeeper } from './chatgpt-plan/keeper'
import { type ChatgptSignInFlow, LoopbackUnavailable } from './chatgpt-plan/service'
import type { DurableStops } from './durable-stops'
import { type CredentialEvent, recordCredentialEvent } from './events'
import { pastedIdentity } from './fingerprint'
import type { RequestCredentialHealth } from './health'
import { CREDENTIAL_RESOURCE_KIND, type CredentialAccessLevel, mayUse } from './may-use'
import { type NativeLoginState, useOnMyMachines } from './native-login-actions'
import type { NativeLoginViewState } from './native-login-views'
import type { CredentialRenewal } from './renewal'
import type { CodexServerAiMarker } from './server-ai-status'
import { SignInRefused as HomeSignInRefused } from './sign-in'
import { cancelSignIn, startSignIn } from './sign-in-attempts'
/** The store tables the credential family reaches. A SessionStore satisfies it. */
import type { CredentialsStore } from './store-port'
import { insertCredentialWithSecret, sealCredentialSecret, VaultLockedError } from './vault'

export type { CredentialsStore }

/** Exactly what the credential family reaches, named. */
export interface CredentialsState {
  readonly store: CredentialsStore
  readonly projects?: SessionStore['repos']
  readonly callerUserId: UserId
  /**
   * Verification, removal everywhere and share notices (Task 13), as a request makes them: rows,
   * the provider's check and machine commands, in any process (POD-8190).
   */
  readonly health: RequestCredentialHealth
  /** What follows a renewal: its notices and its sessions' restarts, rows only (POD-8361). */
  readonly renewal: CredentialRenewal
  /**
   * The stops of the sessions a withdrawn grant or machine ends (POD-7591), judged from their
   * rows and saved in the withdrawing write's own transaction (POD-8188): any process serves it.
   */
  readonly stops: Pick<DurableStops, 'credentialAccessWithdrawn'>
  /** Sign in with ChatGPT and its keeper (Task 14). Absent: not offered here. */
  readonly chatgpt?: ChatgptSignInFlow
  /** OpenAI's revocation at removal (§11): the stored grant and one call, in any process. */
  readonly chatgptKeeper?: Pick<ChatgptPlanKeeper, 'revoke'>
  /**
   * The workspace store a sign-in on a machine moves on in (POD-8117: its attempt row, its
   * `home.ensure`, its terminal's rows). Absent: signing in on a machine is not offered here.
   */
  readonly signInStore?: SessionStore
  readonly native?: NativeLoginState
  /** What `credentials.list` reads for its machine controls, from rows (POD-8162). */
  readonly nativeViews?: NativeLoginViewState
  /** Before a list: check the other machine link holders once (POD-8162). */
  readonly confirmLinks?: () => Promise<void>
  readonly resolveServerAi?: () => Promise<CodexServerAiMarker | undefined>
}

export type CredentialHandler<In, Out> = (state: CredentialsState, input: In) => Out

export interface CredentialCommand {
  readonly contract: AnyCommandContract
  readonly targetPermitted?: PlainTargetCheck
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous table; each entry's
  // input type is pinned by its own contract through the `satisfies` below.
  readonly handler: CredentialHandler<any, unknown>
}

/** Only a person, never an agent session acting for one. */
export const personOnly: PlainTargetCheck = (principal) => principal.kind === 'user'

export const USE_ONLY_MESSAGE = 'You may use this credential but not change it.'

const notFound = (): TRPCError =>
  new TRPCError({ code: 'NOT_FOUND', message: 'no such credential' })
const badRequest = (message: string): TRPCError => new TRPCError({ code: 'BAD_REQUEST', message })

/** The credential the input names, if the caller may change it. */
async function writable(
  state: CredentialsState,
  credentialId: CredentialId,
  allowRevoked = false,
): Promise<{ record: CredentialRecord; access: CredentialAccessLevel }> {
  const record = await state.store.credentials.get(credentialId)
  if (!record || (record.status === 'revoked' && !allowRevoked)) throw notFound()
  const access = await mayUse(state.store, state.callerUserId, record)
  if (access === null) throw notFound()
  if (access === 'use') throw new TRPCError({ code: 'FORBIDDEN', message: USE_ONLY_MESSAGE })
  return { record, access }
}

/** Types a person adds by pasting a secret Podium stores. */
function pasted(type: string): type is CredentialTypeId {
  if (!isCredentialTypeId(type)) return false
  const spec = CREDENTIAL_TYPES[type]
  return spec.store === 'vault' && spec.obtain.includes('paste')
}

/** The user name a git host takes with a token, when the person named none. */
const defaultGitUsername = (host: string): string =>
  host === 'gitlab.com' ? 'oauth2' : host === 'bitbucket.org' ? 'x-token-auth' : 'x-access-token'

/** The ChatGPT module, or a refusal when this server was built without it. */
function chatgptOf(state: CredentialsState): ChatgptSignInFlow {
  if (!state.chatgpt) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Sign in with ChatGPT is not available on this server.',
    })
  }
  return state.chatgpt
}

const signInRefusal = (error: unknown): never => {
  if (error instanceof SignInRefused || error instanceof LoopbackUnavailable) {
    throw badRequest(error.message)
  }
  throw error
}

/** The store a sign-in on a machine moves on in, or a refusal when it is not offered here. */
export function signInStoreOf(state: CredentialsState): SessionStore {
  if (!state.signInStore) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Signing in on a machine is not available on this server.',
    })
  }
  return state.signInStore
}

const homeSignInRefusal = (error: unknown): never => {
  if (error instanceof HomeSignInRefused) {
    if (error.code === 'not-found')
      throw new TRPCError({ code: 'NOT_FOUND', message: error.message })
    throw new TRPCError({
      code: error.refusal === 'machine-not-allowed' ? 'FORBIDDEN' : 'BAD_REQUEST',
      message: error.message,
      ...(error.refusal ? { cause: error } : {}),
    })
  }
  throw error
}

const notPasted = (type: string): TRPCError =>
  badRequest(
    `${isCredentialTypeId(type) ? CREDENTIAL_TYPES[type].title : type} is not added or renewed by pasting it.`,
  )

const vaultRefusal = (error: unknown): never => {
  if (error instanceof VaultLockedError) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message })
  }
  throw error
}

async function event(
  state: CredentialsState,
  i: Omit<CredentialEvent, 'actorUserId'>,
): Promise<void> {
  await recordCredentialEvent(state.store, { ...i, actorUserId: state.callerUserId })
}

/** The `grants.grantee` value for a share input, after the checks a share needs. */
async function granteeColumn(
  state: CredentialsState,
  record: CredentialRecord,
  grantee: CredentialGrantee,
): Promise<string> {
  if (grantee === 'all-members') return ALL_MEMBERS_GRANTEE
  if (grantee.userId === record.ownerUserId) {
    throw badRequest('This credential belongs to that person already.')
  }
  if (!(await state.store.users.get(grantee.userId))) {
    throw badRequest('There is no such member.')
  }
  return grantee.userId
}

const describeGrantee = (grantee: CredentialGrantee): string =>
  grantee === 'all-members' ? ALL_MEMBERS_GRANTEE : grantee.userId

/** How many shares an audit detail names before it only counts the rest. */
const ENDED_NAMED = 50

/**
 * The shares a manage revocation ended with it, for the audit detail
 * (POD-7605): who lost what, and who had given it, so an owner can find why a
 * person lost the key. Empty when the revocation ended nothing else.
 */
function endedWith(ended: readonly GrantRow[]): string {
  if (ended.length === 0) return ''
  const named = ended
    .slice(0, ENDED_NAMED)
    .map((edge) => `${edge.verb} from ${edge.grantee} (given by ${edge.owner})`)
  const more = ended.length - named.length
  return `, and ${ended.length} ${ended.length === 1 ? 'share' : 'shares'} given through it: ${named.join(', ')}${more > 0 ? `, and ${more} more` : ''}`
}

type In<N extends CredentialContractName> = z.infer<(typeof CREDENTIAL_CONTRACTS)[N]['input']>

export const CREDENTIAL_COMMANDS_TRPC = {
  projectEnvironment: {
    contract: CREDENTIAL_CONTRACTS.projectEnvironment,
    targetPermitted: personOnly,
    handler: (async ({ store, projects, callerUserId }, { repoId, scope, name, secret }) => {
      const authorize = async () => {
        // Recheck live authority after sealing, even if the request has already read the caller.
        const role = (await store.users.accessOf([callerUserId])).get(callerUserId)?.role
        if (!role || role === 'support' || (scope === 'workspace' && role !== 'admin'))
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only admins can change workspace values.',
          })
        if (!(await projects?.listRepos())?.some((repo) => repo.repoId === repoId))
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Project not found.' })
      }
      await store.secrets.setProjectValue(
        repoId,
        scope === 'personal' ? callerUserId : null,
        name,
        secret,
        authorize,
      )
      return { ok: true }
    }) satisfies CredentialHandler<In<'projectEnvironment'>, unknown>,
  },
  login: {
    contract: CREDENTIAL_CONTRACTS.login,
    targetPermitted: personOnly,
    handler: ((state, input) => {
      if (!state.native) throw badRequest('Machine login is not available on this server.')
      return state.native.nativeLogin.start({ ...input, ownerUserId: state.callerUserId })
    }) satisfies CredentialHandler<In<'login'>, unknown>,
  },
  useOnMyMachines: {
    contract: CREDENTIAL_CONTRACTS.useOnMyMachines,
    targetPermitted: personOnly,
    handler: ((state, input) => {
      if (!state.native) throw badRequest('Machine login is not available on this server.')
      return useOnMyMachines(state.native, state.callerUserId, input)
    }) satisfies CredentialHandler<In<'useOnMyMachines'>, unknown>,
  },
  add: {
    contract: CREDENTIAL_CONTRACTS.add,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      if (!pasted(input.type)) throw notPasted(input.type)
      if ((input.type === 'git.token') !== (input.git !== undefined)) {
        throw badRequest(
          input.git ? 'Only a git token has a host.' : 'Say which git host this token is for.',
        )
      }
      // Git reads a login as lines: a token with a line break could add an attribute of its own.
      if (input.git && /[\r\n\0]/.test(input.secret)) {
        throw badRequest('This does not look like a git token: it has more than one line.')
      }
      const owner = state.callerUserId
      const identity = {
        ...pastedIdentity(input.type, input.secret, await state.store.secrets.fingerprintKey()),
        ...(input.git
          ? {
              host: input.git.host,
              username: input.git.username ?? defaultGitUsername(input.git.host),
            }
          : {}),
      }
      const same = await state.store.credentials.findByIdentity({
        ownerUserId: owner,
        type: input.type,
        fingerprint: identity.fingerprint,
      })
      if (same) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: `You already added this key as "${same.label}".`,
        })
      }
      const verified = await state.health.verify(input.type, input.secret, input.git?.host)
      if (!verified.ok) throw badRequest(verified.reason)
      const id = newCredentialId()
      await insertCredentialWithSecret(
        state.store,
        {
          id,
          ownerUserId: owner,
          label: input.label,
          type: input.type,
          identity,
          ...(verified.expiresAt ? { expiresAt: verified.expiresAt } : {}),
        },
        input.secret,
      ).catch(vaultRefusal)
      if (verified.providerChecked) await state.health.markVerified(id)
      await event(state, { kind: 'add', credentialId: id, detail: input.type })
      return { credentialId: id }
    }) satisfies CredentialHandler<In<'add'>, unknown>,
  },
  rename: {
    contract: CREDENTIAL_CONTRACTS.rename,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      const { record } = await writable(state, input.credentialId)
      await state.store.credentials.rename(record.id, input.label)
      await event(state, { kind: 'rename', credentialId: record.id })
      return { ok: true as const }
    }) satisfies CredentialHandler<In<'rename'>, unknown>,
  },
  renew: {
    contract: CREDENTIAL_CONTRACTS.renew,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      const { record } = await writable(state, input.credentialId)
      if (!pasted(record.type)) throw notPasted(record.type)
      const verified = await state.health.verify(record.type, input.secret, record.identity.host)
      if (!verified.ok) throw badRequest(verified.reason)
      const identity = pastedIdentity(
        record.type,
        input.secret,
        await state.store.secrets.fingerprintKey(),
      )
      const latest = await state.store.credentials.latestSecret(record.id)
      const stored = await sealCredentialSecret(
        state.store,
        record,
        input.secret,
        latest?.version ?? 0,
      ).catch(vaultRefusal)
      if (stored === 'conflict') {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'This credential was renewed at the same moment. Look at it again, then renew.',
        })
      }
      await state.store.credentials.setIdentity(record.id, { ...record.identity, ...identity })
      if (verified.expiresAt)
        await state.store.credentials.setExpiresAt(record.id, verified.expiresAt)
      if (record.status !== 'ok') await state.store.credentials.setStatus(record.id, 'ok')
      await event(state, { kind: 'renew', credentialId: record.id, detail: `version ${stored}` })
      await state.renewal.afterRenew(record, verified)
      return { ok: true as const }
    }) satisfies CredentialHandler<In<'renew'>, unknown>,
  },
  remove: {
    contract: CREDENTIAL_CONTRACTS.remove,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      const { record } = await writable(state, input.credentialId, true)
      // A grant at the provider ends there first (§11: OpenAI's revocation);
      // removal goes on whatever it answers, and the person is told.
      const providerCall =
        record.status !== 'revoked' &&
        isCredentialTypeId(record.type) &&
        CREDENTIAL_TYPES[record.type].revocation === 'provider-call' &&
        state.chatgptKeeper
          ? await state.chatgptKeeper.revoke(record.id)
          : undefined
      await state.health.removeEverywhere(record.id, state.callerUserId)
      return {
        ok: true as const,
        ...(providerCall ? { providerRevocation: providerCall } : {}),
      }
    }) satisfies CredentialHandler<In<'remove'>, unknown>,
  },
  placementRemoval: {
    contract: CREDENTIAL_CONTRACTS.placementRemoval,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      // A removed credential's placements are still its owner's to act on.
      const { record } = await writable(state, input.credentialId, true)
      const ref = {
        credentialId: record.id,
        machineId: input.machineId as MachineId,
        kind: input.placement,
      } as const
      const placement = await state.store.credentials.getPlacement(ref)
      if (placement?.state !== 'removal-failed')
        return { ok: true as const, state: placement?.state }
      if (input.action === 'dismiss') {
        const dismissed = await state.store.credentials.dismissPlacementRemoval(ref)
        return { ok: true as const, state: dismissed?.state ?? placement.state }
      }
      // Try again: a new run, and its machine command, in one transaction (POD-8075).
      const removals = state.health.placements
      if (removals === undefined) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Removals are not available on this server.',
        })
      }
      const asked = await removals.removePlacement(ref)
      return {
        ok: true as const,
        state: asked === 'pending' ? 'removal-pending' : 'removal-failed',
      }
    }) satisfies CredentialHandler<In<'placementRemoval'>, unknown>,
  },
  chatgptSignInStart: {
    contract: CREDENTIAL_CONTRACTS.chatgptSignInStart,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      const chatgpt = chatgptOf(state)
      if (input.credentialId) {
        const record = await state.store.credentials.get(input.credentialId)
        // Signing in again replaces the account's tokens: the owner's own act.
        if (!record || record.status === 'revoked' || record.ownerUserId !== state.callerUserId) {
          throw notFound()
        }
      }
      if (input.machineId) {
        const machine = await state.store.machines.getMachine(input.machineId)
        if (
          !machine ||
          machine.revokedAt ||
          (await state.store.machines.custodian(input.machineId)) !== state.callerUserId
        ) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown machine' })
        }
      }
      return await chatgpt
        .start({
          ownerUserId: state.callerUserId,
          ...(input.label ? { label: input.label } : {}),
          ...(input.machineId ? { machineId: input.machineId as MachineId } : {}),
          ...(input.credentialId ? { credentialId: input.credentialId } : {}),
        })
        .catch(signInRefusal)
    }) satisfies CredentialHandler<In<'chatgptSignInStart'>, unknown>,
  },
  chatgptSignInComplete: {
    contract: CREDENTIAL_CONTRACTS.chatgptSignInComplete,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      return await chatgptOf(state)
        .completePasted({
          attemptId: input.attemptId,
          pastedUrl: input.pastedUrl,
          actorUserId: state.callerUserId,
        })
        .catch(signInRefusal)
    }) satisfies CredentialHandler<In<'chatgptSignInComplete'>, unknown>,
  },
  signInStart: {
    contract: CREDENTIAL_CONTRACTS.signInStart,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      return await startSignIn(signInStoreOf(state), {
        ownerUserId: state.callerUserId,
        type: input.type,
        machineId: input.machineId as MachineId,
        ...(input.label ? { label: input.label } : {}),
        ...(input.credentialId ? { credentialId: asCredentialId(input.credentialId) } : {}),
      }).catch(homeSignInRefusal)
    }) satisfies CredentialHandler<In<'signInStart'>, unknown>,
  },
  signInCancel: {
    contract: CREDENTIAL_CONTRACTS.signInCancel,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      await cancelSignIn(signInStoreOf(state), input.attemptId, state.callerUserId).catch(
        homeSignInRefusal,
      )
      return { ok: true as const }
    }) satisfies CredentialHandler<In<'signInCancel'>, unknown>,
  },
  share: {
    contract: CREDENTIAL_CONTRACTS.share,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      const caller = state.callerUserId
      // The caller's right to share and the edge it writes are ONE write
      // (POD-7605). Writes are serialised per workspace, so a revocation of the
      // caller's manage either committed before this check, which then refuses,
      // or waits for this edge and its cascade deletes it. Checked outside, a
      // revocation could land between the check and the write and leave an edge
      // from a granter no longer in the chain, which a re-grant would revive.
      const record = await state.store.transact(async () => {
        const { record } = await writable(state, input.credentialId)
        if (input.acknowledgeDisclosure !== true) {
          throw badRequest(
            `${CREDENTIAL_SHARE_DISCLOSURE} Share again with the disclosure acknowledged.`,
          )
        }
        const sharing = isCredentialTypeId(record.type)
          ? CREDENTIAL_TYPES[record.type].sharing
          : 'warn'
        if (sharing === 'warn' && input.acknowledgeWarning !== true) {
          throw badRequest(`${CREDENTIAL_SHARE_WARNING} Share again with the warning acknowledged.`)
        }
        if (input.grantee === 'all-members' && input.verb !== 'use') {
          throw badRequest('Only use can be given to all members; give manage to a person.')
        }
        const grantee = await granteeColumn(state, record, input.grantee)
        await state.store.grants.upsert({
          resourceKind: CREDENTIAL_RESOURCE_KIND,
          resourceId: record.id,
          grantee,
          verb: input.verb,
          owner: caller,
          visibility: 'secret',
          createdAt: new Date().toISOString(),
          actorKind: 'user',
          actorId: caller,
          onBehalfOf: caller,
        })
        await event(state, {
          kind: 'share',
          credentialId: record.id,
          detail: `${input.verb} to ${grantee}`,
        })
        return record
      })
      await state.health.afterShare(record, input.grantee, input.verb, caller)
      return { ok: true as const }
    }) satisfies CredentialHandler<In<'share'>, unknown>,
  },
  unshare: {
    contract: CREDENTIAL_CONTRACTS.unshare,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      // One write, check included, as for share (POD-7605); both verbs go
      // together or not at all.
      const { removed } = await state.store.transact(async () => {
        const { record } = await writable(state, input.credentialId)
        const grantee = describeGrantee(input.grantee)
        const ended: GrantRow[] = []
        let removed = false
        for (const verb of input.verb ? [input.verb] : (['use', 'manage'] as const)) {
          const deleted = await state.store.grants.revoke(
            CREDENTIAL_RESOURCE_KIND,
            record.id,
            grantee,
            verb,
          )
          if (deleted.length > 0) removed = true
          // The named edge comes first; the rest were given through it.
          ended.push(...deleted.slice(1))
        }
        if (removed) {
          await event(state, {
            kind: 'unshare',
            credentialId: record.id,
            detail: `${input.verb ?? 'use and manage'} from ${grantee}${endedWith(ended)}`,
          })
          // A session that ran on the grant stops at once, its turn cut (POD-7591): its stop
          // commits with the grant's removal (POD-8188).
          await state.stops.credentialAccessWithdrawn(record.id)
        }
        return { removed }
      })
      return { ok: true as const, removed }
    }) satisfies CredentialHandler<In<'unshare'>, unknown>,
  },
  allowMachine: {
    contract: CREDENTIAL_CONTRACTS.allowMachine,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      const { record } = await writable(state, input.credentialId)
      if (input.acknowledgeDisclosure !== true) {
        throw badRequest(`${CREDENTIAL_MACHINE_DISCLOSURE} Allow again with this acknowledged.`)
      }
      const machine = await state.store.machines.getMachine(input.machineId)
      if (!machine || machine.revokedAt) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown machine' })
      }
      await state.store.credentials.allowMachine(record.id, input.machineId, state.callerUserId)
      await event(state, {
        kind: 'share',
        credentialId: record.id,
        machineId: input.machineId as MachineId,
        detail: 'allowed on machine',
      })
      return { ok: true as const }
    }) satisfies CredentialHandler<In<'allowMachine'>, unknown>,
  },
  disallowMachine: {
    contract: CREDENTIAL_CONTRACTS.disallowMachine,
    targetPermitted: personOnly,
    handler: (async (state, input) => {
      await state.store.transact(async () => {
        const { record } = await writable(state, input.credentialId)
        await state.store.credentials.disallowMachine(record.id, input.machineId)
        await event(state, {
          kind: 'unshare',
          credentialId: record.id,
          machineId: input.machineId as MachineId,
          detail: 'no longer allowed on machine',
        })
        // A session running on it there stops at its next turn boundary (POD-7591): a machine
        // withdrawn is `machine-not-allowed`, not a taken-back grant. Saved with the change.
        await state.stops.credentialAccessWithdrawn(record.id)
      })
      return { ok: true as const }
    }) satisfies CredentialHandler<In<'disallowMachine'>, unknown>,
  },
} as const satisfies Record<CredentialContractName, CredentialCommand>

export type CredentialCommandName = keyof typeof CREDENTIAL_COMMANDS_TRPC

export const isCredentialCommand = (name: string): name is CredentialCommandName =>
  Object.hasOwn(CREDENTIAL_COMMANDS_TRPC, name)

/** ADR 3 D3, default-closed. */
export function isCredentialCommandExposedOn(name: string, transport: TransportTag): boolean {
  if (!isCredentialCommand(name)) return false
  return CREDENTIAL_COMMANDS_TRPC[name].contract.exposure.includes(transport)
}

export const credentialCommandsOn = (transport: TransportTag): CredentialCommandName[] =>
  CREDENTIAL_CONTRACT_NAMES.filter((n) => isCredentialCommandExposedOn(n, transport))

export const credentialRegistryClassificationErrors = (): string[] =>
  registryClassificationErrors(Object.values(CREDENTIAL_COMMANDS_TRPC).map((c) => c.contract))
