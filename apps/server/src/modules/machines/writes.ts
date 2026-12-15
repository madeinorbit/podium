/**
 * THE MACHINE WRITES A REQUEST MAKES, FROM ROWS (POD-8188).
 *
 * Sharing, custody (transfer, adoption, supersession), revocation, the service assignment, a
 * rename, the update-channel pin and the pairing codes. Each reads the rows its decision rests
 * on inside its own write transaction and writes rows only, so any server process serves it,
 * one with only the `api` role included; nothing here reads or keeps a daemon link.
 *
 * What the machine's daemon must hear reaches the process that holds its link from the rows:
 * - A revocation: the local refresh of the machine rows retires the machine's connections in
 *   every process (`MachinesService.applyMachineWrite`), and the hello handshake reads the row
 *   and refuses a revoked machine, also after a restart.
 * - A service assignment: a machine nudge in the write's transaction; the link holder sends
 *   the assignment from the row ({@link MACHINE_ASSIGNMENT_NUDGE}).
 *
 * `MachinesService` delegates its methods of the same names here, so the machine process and an
 * api process run the same code.
 */

import {
  asUserId,
  type MachineId,
  type MachineServiceAssignment,
  SHARED_MACHINE_ACCOUNT_WARNING,
  type UpdateChannel,
  type UserId,
} from '@podium/model'
import type { MachineVerb } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import type { SettingsAuditRow } from '../../store/settings-audit'
import { nudgeMachine } from '../machine-nudges'
import { CLOUD_MACHINE_NOT_SHARED } from './cloud-custody'
import {
  type MachineManagementContext,
  type MachineWriteHost,
  machineTransition,
} from './enrollment'
import { machineLimit, requireMachineRoom } from './machine-limit'
import { revokeMachineRows } from './revoke'

export type { MachineWriteHost }

import type { MachineRecordWriter, PairingGrant } from './service'

/** The machine nudge topic of a changed service assignment: the link holder sends it. */
export const MACHINE_ASSIGNMENT_NUDGE = 'machine-assignment'

export type MachineWriteAttribution = Pick<SettingsAuditRow, 'actorKind' | 'actorId' | 'onBehalfOf'>

/** Give one person a verb on a machine; the grant and its audit row commit together (POD-6700). */
export async function shareMachine(
  host: MachineWriteHost,
  id: MachineId,
  grantee: string,
  verb: MachineVerb,
  attribution: {
    actor: string
    onBehalfOf: string
    manage?: (machineId: MachineId) => boolean
    /** `false` from a transport caller that has not acknowledged the
     *  shared-machine warning; absent for in-process callers. */
    acknowledgeSharedMachine?: boolean
  },
): Promise<void> {
  const { store } = host.deps
  const machine = await store.machines.getMachine(id)
  if (!machine || machine.revokedAt)
    throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${id}'` })
  // A cloud machine is its member's alone (POD-8516, design 5.4).
  if ((await store.cloudMachines.get(id)) !== undefined)
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: CLOUD_MACHINE_NOT_SHARED })
  const custodian = await store.machines.custodian(id)
  if (
    attribution.manage?.(id) === false ||
    (custodian !== attribution.onBehalfOf &&
      (await store.users.roleOf(asUserId(attribution.onBehalfOf))) !== 'admin')
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'only the machine owner or an admin may change sharing',
    })
  }
  // THE GRANT-TIME WARNING (POD-6300; design §2.4, Q1). Giving another
  // person `use` puts their agents under this machine's one OS account beside
  // the custodian's. There is no accept step, so the grantor is shown the
  // warning and acknowledges it before the grant is written.
  if (verb === 'use' && attribution.acknowledgeSharedMachine === false && custodian !== grantee) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `${SHARED_MACHINE_ACCOUNT_WARNING} Share again with the warning acknowledged to give this person use of the machine.`,
    })
  }
  const actorKind = attribution.actor.startsWith('session:')
    ? 'agent'
    : attribution.actor.startsWith('system:')
      ? 'system'
      : 'user'
  const actorId = attribution.actor.includes(':')
    ? attribution.actor.slice(attribution.actor.indexOf(':') + 1)
    : attribution.actor
  const now = new Date().toISOString()
  // Re-sharing an edge that exists writes neither: nothing about who may use it changed.
  await store.transact(async () => {
    const existing = await store.grants.loadForResource('machine', id)
    if (existing.some((edge) => edge.grantee === grantee && edge.verb === verb)) return
    await store.grants.upsert({
      resourceKind: 'machine',
      resourceId: id,
      grantee,
      verb,
      owner: attribution.onBehalfOf,
      visibility: 'owned-compute',
      createdAt: now,
      actorKind,
      actorId,
      onBehalfOf: attribution.onBehalfOf,
    })
    await store.settingsAudit.append({
      command: 'machines.share',
      outcome: 'applied',
      actorKind,
      // The whole actor, as every settings audit row names it.
      actorId: attribution.actor,
      onBehalfOf: attribution.onBehalfOf,
      detail: { machineId: id, grantee, verb },
      redactedPaths: [],
      createdAt: now,
    })
  })
}

/**
 * Remove one person's grant (POD-6700). The grantee can start nothing new
 * there from the commit on; a session already running is not stopped, and
 * input queued to it is judged again at dispatch. Removing an absent edge is
 * a no-op and records nothing.
 */
export async function unshareMachine(
  host: MachineWriteHost,
  id: MachineId,
  grantee: string,
  verb: MachineVerb,
  owner: string,
  context: MachineManagementContext & { attribution?: MachineWriteAttribution } = {},
): Promise<void> {
  const { store } = host.deps
  const machine = await store.machines.getMachine(id)
  if (!machine || machine.revokedAt)
    throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${id}'` })
  const custodian = await store.machines.custodian(id)
  if (
    context.manage?.(id) === false ||
    (custodian !== owner && (await store.users.roleOf(asUserId(owner))) !== 'admin')
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'only the machine owner or an admin may change sharing',
    })
  }
  // The custodian's own edges come and go with custody (transfer, release),
  // never through unshare.
  if (grantee === custodian) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'the custodian’s own access cannot be removed; transfer custody instead',
    })
  }
  await store.transact(async () => {
    if (!(await store.grants.remove('machine', id, grantee, verb))) return
    await store.settingsAudit.append({
      command: 'machines.unshare',
      outcome: 'applied',
      ...(context.attribution ?? {
        actorKind: 'user' as const,
        actorId: owner,
        onBehalfOf: owner,
      }),
      detail: { machineId: id, grantee, verb },
      redactedPaths: [],
      createdAt: new Date().toISOString(),
    })
  })
}

/**
 * Retain the audit identity, remove the grants and record the revocation, in one transaction:
 * `onRevoked` ends what goes with the machine there (its machine commands, POD-7688). The
 * machine's connections are retired by the local refresh of the machine rows, in the process
 * that holds them.
 */
export async function revokeMachine(
  host: MachineWriteHost,
  id: MachineId,
  opts: {
    by?: string | null
    attribution?: MachineWriteAttribution
    onRevoked?: (machineId: MachineId) => Promise<void>
  } = {},
): Promise<void> {
  await machineTransition(
    host,
    async () => {
      await revokeMachineRows(host.deps.store, id, {
        attribution: opts.attribution ?? {
          actorKind: opts.by ? ('user' as const) : ('system' as const),
          actorId: opts.by ?? 'system:machine-revoke',
          onBehalfOf: opts.by ?? null,
        },
        ...(opts.onRevoked ? { onRevoked: opts.onRevoked } : {}),
      })
    },
    async () => {},
    'machines:revoke:announce',
  )
}

/**
 * Change which services a machine runs (ADR 2 D10, POD-6417). The row and a nudge of the
 * machine commit together: the process holding the machine's link sends the assignment from
 * the row ({@link MACHINE_ASSIGNMENT_NUDGE}), whichever process wrote it.
 */
export async function changeAssignment(
  host: MachineWriteHost,
  machineId: MachineId,
  assignment: MachineServiceAssignment,
  requestId: string,
): Promise<void> {
  const { store } = host.deps
  const result = await store.transact(async () => {
    const result = await store.machines.replaceExecutionAssignment(machineId, assignment, {
      version: 1,
      source: 'admin-assignment',
      requestId,
    })
    if (result === 'updated') await nudgeMachine(store, machineId, MACHINE_ASSIGNMENT_NUDGE)
    return result
  })
  if (result === 'missing') throw new TRPCError({ code: 'NOT_FOUND', message: 'unknown machine' })
  if (result === 'server-transfer-required')
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'move the server through server transfer',
    })
}

/** Rename a machine on the command's writer. */
export async function renameMachine(
  host: MachineWriteHost,
  id: MachineId,
  name: string,
  writer?: MachineRecordWriter,
): Promise<void> {
  await host.deps.store.machines.renameMachine(id, name, writer)
}

/** Persist the selected source independently for every joined machine.
 *  `null` removes the pin and hands the machine back to the fleet default. */
export async function setUpdateChannel(
  host: MachineWriteHost,
  id: MachineId,
  channel: UpdateChannel | null,
  writer?: MachineRecordWriter,
): Promise<void> {
  const machine = await host.deps.store.machines.getMachine(id)
  if (!machine || machine.revokedAt)
    throw new TRPCError({ code: 'NOT_FOUND', message: `unknown or revoked machine '${id}'` })
  await host.deps.store.machines.setUpdateChannel(id, channel, writer)
}

/** Issue a short-lived, single-use pairing code for a new daemon (UI shows it).
 *  Hub role only — without an injected pairing manager this server does not
 *  accept new machines, so minting is a caller error, surfaced loudly. */
export async function mintPairingCode(
  host: MachineWriteHost,
  grant: PairingGrant = {},
): Promise<string> {
  // A code for a machine the plan has no room for is not handed out (POD-8439): an early,
  // friendly refusal. The enrolment compares again, under the workspace write lock.
  await requireMachineRoom(host, await machineLimit(host))
  return await mintCode(host, grant)
}

/** Save a code with its grant. Pairing is a hub capability: elsewhere, minting refuses. */
async function mintCode(host: MachineWriteHost, grant: PairingGrant): Promise<string> {
  if (!host.deps.pairing)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'inbound pairing is disabled on this server',
    })
  return await host.deps.pairing.mint(grant)
}

/** Bind replacement authority to the revoked credential, never merely its id. */
export async function mintReplacementPairingCode(
  host: MachineWriteHost,
  id: MachineId,
  grant: PairingGrant,
  byAdmin = false,
): Promise<string> {
  const { store } = host.deps
  // The plan's machine limit (POD-8439), read before the transaction: the revoked machine
  // made live again is one more live machine.
  const limit = await machineLimit(host)
  const pairing = host.deps.pairing
  const prepared = await pairing?.prepareMint()
  // The row and incarnation read, the decision and the code's insert are one write
  // transaction (`machine_pairing_codes` is a workspace table): a revoke or replacement
  // that commits first is read here; one that commits after changes the incarnation the
  // code is bound to, and the pair refuses it.
  return await store.transact(async () => {
    const row = await store.machines.getMachine(id)
    if (!row?.revokedAt)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'replacement requires a revoked machine',
      })
    if (row.supersededBy)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'superseded machine identities cannot be re-enrolled',
      })
    if (
      !byAdmin &&
      (!grant.ownerUserId || (await store.machines.custodian(id)) !== grant.ownerUserId)
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'replacement requires an administrator or the machine grantee',
      })
    }
    const incarnation = await store.machines.credentialIncarnation(id)
    if (!incarnation)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'replacement credential is absent',
      })
    await requireMachineRoom(host, limit)
    if (!pairing || !prepared)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'inbound pairing is disabled on this server',
      })
    return await pairing.mintPrepared(prepared, {
      ...grant,
      replaceMachineId: id,
      replaceIncarnation: incarnation,
    })
  })
}

/** The minter's authorization generation, which a pairing code is bound to. */
export async function ownerAuthzGeneration(
  host: MachineWriteHost,
  owner: UserId,
): Promise<number | undefined> {
  return await host.deps.store.users.authzGenerationOf(owner)
}
