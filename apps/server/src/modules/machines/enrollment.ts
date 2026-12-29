import { createHash } from 'node:crypto'
import type { MachineId, UserId } from '@podium/model'
import type { DaemonHandshake, UpdateKeyRotation } from '@podium/protocol'
import { parseWirePublicKey } from '@podium/runtime/signing'
import { TRPCError } from '@trpc/server'
import { LimitsUnavailable, type PlanLimitReached } from '../../plan-limits'
import { afterCommit, spanOpen } from '../../store/executor/executor'
import type { SettingsAuditRow } from '../../store/settings-audit'
import { servedUpdateKeyRotations } from '../workspace-import/update-key'
import { CLOUD_MACHINE_NOT_SHARED } from './cloud-custody'
import {
  type MachineLimit,
  machineLimit,
  machineRoomRefusal,
  requireMachineRoom,
} from './machine-limit'
import type { MachinesDeps, PairingGrant } from './service'

/**
 * What a machine write needs (POD-8188): the store and the hooks any composition has. The
 * custody transitions and the code mints take only this, so an api process runs them.
 */
export interface MachineWriteHost {
  readonly deps: Pick<
    MachinesDeps,
    'store' | 'userExists' | 'compareMachineRecords' | 'pairing' | 'workspaceLimits'
  >
}

/** Database-owned machine credentials and custody transitions. */
export interface EnrollmentHost extends MachineWriteHost {
  readonly deps: MachinesDeps
  hasSupervisor(machineId: MachineId): boolean
  /** A pairing replaced the revocation `revokedAt` of this machine: its fence here lifts now. */
  replaceIncarnation(machineId: MachineId, revokedAt: string): void
}

/** Client-facing hello/pair refusal — identical for every denial (D19.4 / D20). */
export const HELLO_DENIED_REASON = 'unknown machine — re-pair'

/** sha-256 hex of a secret — matches the store's token-hash scheme. */
export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

/**
 * Pairing creates one identity. Replacing a retained revoked row requires a code
 * explicitly scoped to that identity by an authorized administrator. Collision
 * checks precede code consumption; conditional storage supplies a second fence.
 * Hello checks the current, non-revoked credential and never recovers over a row.
 */
/** A key proof is supplied only by the gateway after consuming its connection nonce.
 * It is not a wire field on legacy hello; that parser never admits it. */
export type MachineAuthenticationFrame = DaemonHandshake & {
  keyProof?: { transcript: string; signature: string }
}

export interface DaemonAuthenticationOptions {
  readonly bindingSessionIds?: readonly string[]
  /** Authenticate existing durable identity without mutating its projection. */
  readonly verifyOnly?: boolean
  readonly source?: 'supervisor' | 'legacy-daemon'
}

/**
 * A custody transition: its database write, then the steps outside the database
 * (`machinesChanged` on this process's bus).
 *
 * No lock in this process's memory orders transitions of one machine: any number of
 * server processes serve them. Each `write` reads the rows its decision rests on inside
 * its own write transaction, which holds the workspace write lock, so of two transitions
 * of one machine the second reads the first's commit and refuses or returns without a
 * change (docs/agents/server-data.md, "One at a time across server processes").
 *
 * Outside a unit of work, `write` opens its own transaction and `outside` runs after
 * it. INSIDE one (the sync write entry point, POD-6417) `outside` runs after the
 * unit's commit and never on a rollback (ADR 2 D10). The outside steps change only this
 * process's memory: a process that dies before them loses nothing saved, and every
 * other process learns of the change from its local refresh of the machine rows.
 */
export async function machineTransition(
  host: MachineWriteHost,
  write: () => Promise<void>,
  outside: () => Promise<void>,
  label: string,
): Promise<void> {
  const save = () =>
    host.deps.compareMachineRecords ? host.deps.compareMachineRecords(write) : write()
  if (spanOpen()) {
    await save()
    afterCommit(outside, label)
    return
  }
  await save()
  await outside()
}

/**
 * Whether a grant that enrolls a cloud machine (docs/design/cloud-machines.md 5.1) names this
 * daemon: the pre-created id and the key the control plane read from the machine. A grant without
 * the two fields enrolls no cloud machine, and neither does one with only one of them.
 */
function enrollsPending(
  grant: PairingGrant | undefined,
  frame: { readonly machineId: MachineId; readonly publicKey?: string },
): 'no' | 'match' | 'mismatch' {
  if (grant?.enrollMachineId === undefined && grant?.enrollPublicKey === undefined) return 'no'
  return grant.enrollMachineId === frame.machineId && grant.enrollPublicKey === frame.publicKey
    ? 'match'
    : 'mismatch'
}

/** How the enrolment transaction of a pair ended. */
type Enrolment = 'enrolled' | 'replaced' | 'taken' | 'minter' | 'limit'

/**
 * Pair or hello. Pair decides on the machine row it reads inside the enrolment
 * transaction; hello writes no decision (see below).
 */
export async function authenticateDaemon(
  host: EnrollmentHost,
  frame: MachineAuthenticationFrame,
  options: DaemonAuthenticationOptions = {},
): Promise<
  | {
      ok: true
      machineId: MachineId
      name: string
      token?: string
      enrolledPublicKey?: string
      pairingGrant?: PairingGrant
      updatePubkey?: string
      updateKeyRotations?: readonly UpdateKeyRotation[]
    }
  /** `peerMessage`: words the pairing daemon may show (a plan's limit), past the generic denial. */
  | { ok: false; reason: string; peerMessage?: string }
> {
  const deps = host.deps
  if (frame.type === 'pair') {
    // Recovery-only holds a query-only database. Pairing necessarily redeems a
    // code and creates a row, so verify-only fails closed
    // before any of those effects can begin.
    if (options.verifyOnly) return { ok: false, reason: HELLO_DENIED_REASON }
    // No pairing manager = node role: this server is not a rendezvous point,
    // so new machines can't join it. Returning daemons (`hello`) still work.
    if (!deps.pairing) return { ok: false, reason: 'pairing is disabled on this server' }
    if (!frame.publicKey || !parseWirePublicKey(frame.publicKey)) {
      return { ok: false, reason: 'valid machine public key required' }
    }
    // Existence check BEFORE redeem: a collision must not burn a single-use code.
    // The peer proposed this id; the directory decides, and an existing row is a
    // hard no — otherwise a valid pair code rebinds someone else's tokenHash.
    // These early reads only spare the code: the enrolment below decides on the
    // row it reads again inside its own transaction.
    const existing = await deps.store.machines.getMachine(frame.machineId)
    const proposedGrant = await deps.pairing.peek?.(frame.code)
    if (
      proposedGrant?.clientRegistration &&
      (proposedGrant.clientRegistration.machineId !== frame.machineId ||
        (proposedGrant.clientRegistration.publicKey !== undefined &&
          proposedGrant.clientRegistration.publicKey !== frame.publicKey))
    ) {
      return { ok: false, reason: HELLO_DENIED_REASON }
    }
    const enrolling = enrollsPending(proposedGrant, frame)
    if (enrolling === 'mismatch') return { ok: false, reason: HELLO_DENIED_REASON }
    if (enrolling === 'match') {
      if (!(await deps.store.machines.awaitsEnrollment(frame.machineId)))
        return { ok: false, reason: 'machine id already registered' }
    } else if (
      existing &&
      (!existing.revokedAt || proposedGrant?.replaceMachineId !== frame.machineId)
    ) {
      return { ok: false, reason: 'machine id already registered' }
    }
    if (
      proposedGrant?.replaceMachineId &&
      (!existing || proposedGrant.replaceMachineId !== frame.machineId)
    ) {
      return { ok: false, reason: 'replacement target does not match' }
    }
    if (
      existing &&
      enrolling === 'no' &&
      proposedGrant?.replaceIncarnation !==
        (await deps.store.machines.credentialIncarnation(frame.machineId))
    ) {
      return { ok: false, reason: 'replacement credential has changed' }
    }
    // The plan's machine limit (POD-8439), read before the code is used and before the
    // enrolment transaction: on hosted it is a query to another database. Compared inside.
    let limit: MachineLimit | undefined
    try {
      limit = await machineLimit(host)
    } catch (error) {
      if (!(error instanceof LimitsUnavailable)) throw error
      return { ok: false, reason: error.message, peerMessage: error.message }
    }
    let limitRefusal: PlanLimitReached | undefined
    // The code is used up here, in its own statement, whatever follows (single use):
    // never inside the enrolment transaction, whose rollback would give it back. A
    // process that dies between this redeem and the enrolment commit leaves the code
    // used and no machine row; the person mints a new code.
    const pairingGrant = await deps.pairing.redeem(frame.code)
    if (!pairingGrant) {
      return { ok: false, reason: 'invalid or expired code' }
    }
    if (
      pairingGrant.clientRegistration &&
      (pairingGrant.clientRegistration.machineId !== frame.machineId ||
        (pairingGrant.clientRegistration.publicKey !== undefined &&
          pairingGrant.clientRegistration.publicKey !== frame.publicKey))
    ) {
      return { ok: false, reason: HELLO_DENIED_REASON }
    }
    const enrollment = enrollsPending(pairingGrant, frame)
    if (enrollment === 'mismatch') return { ok: false, reason: HELLO_DENIED_REASON }
    const updatePubkey = deps.updatePubkey?.()
    const updateKeyRotations = deps.updateKeyRotations?.()
    // A cloud machine was named when its row was made.
    const name = enrollment === 'match' && existing ? existing.name : (frame.name ?? frame.hostname)
    const ownerUserId = pairingGrant.ownerUserId
    if (
      !ownerUserId ||
      !deps.installationId ||
      pairingGrant.installationId !== deps.installationId
    ) {
      return { ok: false, reason: HELLO_DENIED_REASON }
    }
    const now = new Date().toISOString()
    const publicKey = frame.publicKey
    let replacedRevocation: string | undefined
    const enrolled = await deps.store.transact(async (): Promise<Enrolment> => {
      // Re-read in the enrollment transaction: minting a code does not freeze eligibility.
      // `get` answers nothing for a disabled or removed member, and a code minted
      // before any change to the minter's authority is no longer theirs (POD-6883).
      const member = await deps.store.users.get(ownerUserId)
      if (!member) return 'minter'
      if (
        pairingGrant.ownerAuthzGeneration !== undefined &&
        (await deps.store.users.authzGenerationOf(ownerUserId)) !==
          pairingGrant.ownerAuthzGeneration
      )
        return 'minter'
      // The decision rests on this read, under the workspace write lock: a pair or a
      // revoke that committed since the early check is seen here. A live row, or a
      // retained revoked row this grant does not name, is never enrolled over; a grant
      // that names a row which is gone enrols nothing either.
      const current = await deps.store.machines.getMachine(frame.machineId)
      if (enrollment === 'match') {
        // The pending row was made for this member and counted against the plan then, so the
        // machine limit is not compared again. The conditional update lets one pair win.
        if ((await deps.store.machines.custodian(frame.machineId)) !== ownerUserId) return 'taken'
        const enrolledHere = await deps.store.machines.enrollPendingMachine({
          id: frame.machineId,
          publicKey,
          hostname: frame.hostname,
        })
        if (!enrolledHere) return 'taken'
        await deps.store.settingsAudit.append({
          command: 'machines.enroll',
          outcome: 'applied',
          actorKind: 'user',
          actorId: ownerUserId,
          onBehalfOf: ownerUserId,
          detail: { machineId: frame.machineId },
          redactedPaths: [],
          createdAt: now,
        })
        return 'enrolled'
      }
      const replacing = pairingGrant.replaceMachineId === frame.machineId
      if (current ? !current.revokedAt || !replacing : pairingGrant.replaceMachineId !== undefined)
        return 'taken'
      if (
        current &&
        (await deps.store.machines.custodian(current.id)) !== ownerUserId &&
        (pairingGrant.clientRegistration !== undefined || member.role !== 'admin')
      )
        return 'taken'
      // Every outcome below makes a live machine: a new one, or a revoked one live again.
      limitRefusal = await machineRoomRefusal(host, limit)
      if (limitRefusal) return 'limit'
      const changed = await deps.store.machines.enrollMachine(
        {
          id: frame.machineId,
          name: pairingGrant.clientRegistration && current ? current.name : name,
          hostname: frame.hostname,
          tokenHash: '',
          credentialKind: 'ed25519',
          publicKey,
          ownerUserId,
          podiumManaged:
            pairingGrant.clientRegistration && current
              ? current.podiumManaged
              : (pairingGrant.podiumManaged ?? true),
          assignment: pairingGrant.clientRegistration
            ? { server: false, agentExecution: false }
            : (frame.assignment ?? {
                server: false,
                agentExecution: options.source !== 'supervisor',
              }),
          assignmentEvidence: {
            version: 1,
            source: options.source === 'supervisor' ? 'supervisor-enrollment' : 'daemon-enrollment',
            requestId: frame.machineId,
          },
        },
        // Bound to the revoked row as read here and to the grant's credential
        // incarnation: a replacement that committed in between changes nothing.
        current?.revokedAt ?? undefined,
        pairingGrant.replaceIncarnation,
      )
      if (!changed) return 'taken'
      // A replacement names the revoked row it brings back; a first pairing is an event
      // of its own (POD-8457): who paired which machine. No key, no code.
      await deps.store.settingsAudit.append({
        command: current ? 'machines.replace' : 'machines.enroll',
        outcome: 'applied',
        actorKind: 'user',
        actorId: ownerUserId,
        onBehalfOf: ownerUserId,
        detail: current
          ? { machineId: frame.machineId, previousRevokedAt: current.revokedAt }
          : { machineId: frame.machineId },
        redactedPaths: [],
        createdAt: now,
      })
      replacedRevocation = current?.revokedAt ?? undefined
      return current ? 'replaced' : 'enrolled'
    })
    if (enrolled === 'minter') return { ok: false, reason: 'invalid or expired code' }
    if (enrolled === 'taken') return { ok: false, reason: 'machine id already registered' }
    if (enrolled === 'limit' && limitRefusal)
      return { ok: false, reason: limitRefusal.message, peerMessage: limitRefusal.message }
    // After the commit, in this process only. A replacement is accepted only for a REVOKED row,
    // and when that revoke committed every process's local refresh of the machine rows retired
    // the machine's links and fenced it (MachinesService.applyMachineWrite). The fence must lift
    // before this answer: the gateway registers the pairing link next, and the refresh that reads
    // the live row comes later (POD-9227). During a link hand-over the old link may sit on another
    // machine process, where that refresh lifts the fence. A process that dies before this line
    // loses nothing saved.
    if (enrolled === 'replaced' && replacedRevocation)
      host.replaceIncarnation(frame.machineId, replacedRevocation)

    return {
      ok: true,
      machineId: frame.machineId,
      name,
      enrolledPublicKey: publicKey,
      pairingGrant,
      ...(updatePubkey === undefined ? {} : { updatePubkey }),
      ...(updateKeyRotations === undefined ? {} : { updateKeyRotations }),
    }
  }
  const verified = frame.keyProof
    ? await deps.store.machines.verifyMachineSignature(
        frame.machineId,
        frame.keyProof.transcript,
        frame.keyProof.signature,
      )
    : await deps.store.machines.getMachineByToken(frame.machineId, frame.token)
  if (verified) {
    // Hello writes no decision: `touchMachine` only stamps `last_seen_at`. A revoke that
    // commits after this read is caught by the credential fence the gateway took before
    // the handshake (MachinesService.credentialFence) or, once attached, by the local
    // refresh that retires a revoked machine's connections in every process.
    const row = await deps.store.machines.getMachine(frame.machineId)
    if (!row || row.revokedAt || row.supersededBy) return { ok: false, reason: HELLO_DENIED_REASON }
    if (
      !options.verifyOnly &&
      (options.source === 'supervisor' || !host.hasSupervisor(frame.machineId))
    ) {
      await deps.store.machines.touchMachine(frame.machineId, frame.hostname)
    }
    const name = row.name ?? frame.hostname
    const updatePubkey = deps.updatePubkey?.()
    const updateKeyRotations = await helloRotations(deps, updatePubkey)
    return {
      ok: true,
      machineId: frame.machineId,
      name,
      ...(updatePubkey ? { updatePubkey } : {}),
      ...(updateKeyRotations ? { updateKeyRotations } : {}),
    }
  }
  if (frame.keyProof) return { ok: false, reason: HELLO_DENIED_REASON }
  // A rejected credential or missing database row always requires re-pairing.
  // Historical ledger files are never authority for credentials or custody.
  return { ok: false, reason: HELLO_DENIED_REASON }
}

/** The rotations a returning machine is served (`servedUpdateKeyRotations`, POD-9045). */
async function helloRotations(
  deps: MachinesDeps,
  updatePubkey: string | undefined,
): Promise<readonly UpdateKeyRotation[] | undefined> {
  const deployment = deps.updateKeyRotations?.()
  if (updatePubkey === undefined) return deployment
  return servedUpdateKeyRotations(
    updatePubkey,
    deployment,
    await deps.store.settings.moveUpdateKeyRotation(),
  )
}

/** Database-owned ownership transfer. */
export async function transferOwnership(
  host: EnrollmentHost,
  machineId: MachineId,
  newOwnerUserId: UserId,
  opts: { skipRowUpdate?: boolean; txnId?: string } = {},
): Promise<void> {
  const row = await host.deps.store.machines.getMachine(machineId)
  if (!row || row.revokedAt)
    throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${machineId}'` })
  if (opts.skipRowUpdate) return
  await host.deps.store.machines.setMachineOwner(machineId, newOwnerUserId)
}

/** Authenticated transport attribution and agent-scope narrowing, never payload input. */
export interface MachineManagementContext {
  manage?: (machineId: MachineId) => boolean
  attribution?: Pick<SettingsAuditRow, 'actorKind' | 'actorId' | 'onBehalfOf'>
}

/** Owners and admins may change custody; a delegated manage grant alone cannot. */
export async function transferMachineOwnership(
  host: MachineWriteHost,
  id: MachineId,
  newOwnerUserId: UserId,
  actor: UserId,
  context: MachineManagementContext = {},
): Promise<void> {
  if (!(await host.deps.userExists?.(newOwnerUserId)))
    throw new TRPCError({ code: 'NOT_FOUND', message: `unknown user: ${newOwnerUserId}` })
  const scopeAllowed = context.manage?.(id) !== false
  await machineTransition(
    host,
    async () => {
      await host.deps.store.transact(async () => {
        const machine = await host.deps.store.machines.getMachine(id)
        if (!machine || machine.revokedAt)
          throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${id}'` })
        const custodian = await host.deps.store.machines.custodian(id)
        const admin = (await host.deps.store.users.roleOf(actor)) === 'admin'
        if (!scopeAllowed || (custodian !== actor && !admin)) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'only the machine owner or an admin may transfer ownership',
          })
        }
        if (newOwnerUserId === custodian)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'machine is already owned by that user',
          })
        // A cloud machine is its member's (POD-8516, design 5.4): it moves only when its owner
        // is no longer an active member, never from one active member to another.
        if (
          custodian !== null &&
          (await host.deps.store.cloudMachines.get(id)) !== undefined &&
          (await host.deps.store.users.accessState(custodian)) === 'active'
        ) {
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: CLOUD_MACHINE_NOT_SHARED })
        }
        await host.deps.store.grants.removeAllForResource('machine', id)
        await host.deps.store.machines.setMachineOwner(id, newOwnerUserId)
        await host.deps.store.settingsAudit.append({
          command: admin && newOwnerUserId === actor ? 'takeover' : 'machines.transferOwnership',
          outcome: 'applied',
          ...(context.attribution ?? {
            actorKind: 'user' as const,
            actorId: actor,
            onBehalfOf: actor,
          }),
          detail: { machineId: id, previousOwnerUserId: custodian, newOwnerUserId },
          redactedPaths: [],
          createdAt: new Date().toISOString(),
        })
      })
    },
    async () => {},
    'machines:transfer',
  )
}

export async function effectiveOwner(
  host: EnrollmentHost,
  machineId: MachineId,
): Promise<UserId | null | undefined> {
  return (await host.deps.store.machines.getMachine(machineId))
    ? await host.deps.store.machines.custodian(machineId)
    : undefined
}

/** Adoption is a separate, admin-only transition from explicitly unowned custody. */
export async function adoptMachine(
  host: MachineWriteHost,
  id: MachineId,
  newOwnerUserId: UserId,
  actor: UserId,
  context: MachineManagementContext = {},
): Promise<void> {
  if (context.manage?.(id) === false || (await host.deps.store.users.roleOf(actor)) !== 'admin') {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'only an admin may adopt a machine' })
  }
  if (!(await host.deps.userExists?.(newOwnerUserId)))
    throw new TRPCError({ code: 'NOT_FOUND', message: `unknown user: ${newOwnerUserId}` })
  await machineTransition(
    host,
    async () => {
      await host.deps.store.transact(async () => {
        const machine = await host.deps.store.machines.getMachine(id)
        if (!machine || machine.revokedAt)
          throw new TRPCError({ code: 'NOT_FOUND', message: `unknown machine '${id}'` })
        if ((await host.deps.store.machines.custodian(id)) !== null)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'machine already has an owner — use transfer ownership',
          })
        await host.deps.store.grants.removeAllForResource('machine', id)
        await host.deps.store.machines.setMachineOwner(id, newOwnerUserId)
        await host.deps.store.settingsAudit.append({
          command: newOwnerUserId === actor ? 'takeover' : 'machines.adopt',
          outcome: 'applied',
          ...(context.attribution ?? {
            actorKind: 'user' as const,
            actorId: actor,
            onBehalfOf: actor,
          }),
          detail: { machineId: id, previousOwnerUserId: null, newOwnerUserId },
          redactedPaths: [],
          createdAt: new Date().toISOString(),
        })
      })
    },
    async () => {},
    'machines:adopt',
  )
}

/** One admin-authorized decision for client enrollment and retained revoked identity.
 * The row read, the decision and the code's insert are one write transaction; the
 * replacement incarnation the code carries fences its later redemption. */
export async function mintClientRegistrationCode(
  host: MachineWriteHost,
  request: { machineId: MachineId; publicKey?: string },
  actor: UserId,
): Promise<string> {
  // The plan's machine limit (POD-8439), read before the transaction; compared in it below.
  const limit = await machineLimit(host)
  const pairing = host.deps.pairing
  const prepared = await pairing?.prepareMint()
  return await host.deps.store.transact(async () => {
    if ((await host.deps.store.users.roleOf(actor)) !== 'admin')
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'client registration requires a current administrator',
      })
    if (request.publicKey !== undefined && !parseWirePublicKey(request.publicKey))
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'invalid retained machine key' })
    const row = await host.deps.store.machines.getMachine(request.machineId)
    if (row?.supersededBy)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'superseded machine identities cannot be re-enrolled',
      })
    if (row && !row.revokedAt)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'machine already registered; reconnect with its retained credential',
      })
    const incarnation = row
      ? await host.deps.store.machines.credentialIncarnation(request.machineId)
      : undefined
    if (row && (!request.publicKey || incarnation !== request.publicKey))
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'retained machine key does not match the revoked identity',
      })
    if (row && (await host.deps.store.machines.custodian(request.machineId)) !== actor)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message:
          'automatic client registration requires the current custodian; use explicit replacement',
      })
    if (!pairing || !prepared)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'inbound pairing is disabled on this server',
      })
    // A new identity, or a revoked one made live again: one more live machine.
    await requireMachineRoom(host, limit)
    // The code's row joins this transaction (`machine_pairing_codes` is a workspace table).
    return await pairing.mintPrepared(prepared, {
      ownerUserId: actor,
      podiumManaged: row?.podiumManaged ?? true,
      copyAgentCredentials: false,
      clientRegistration: request,
      ...(row ? { replaceMachineId: request.machineId, replaceIncarnation: incarnation } : {}),
    })
  })
}
