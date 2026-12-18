/**
 * THE FLEET AUTHORIZATION GATE (POD-1079) — the runtime that finally READS
 * `roleFloor` and `machineVerb`.
 *
 * POD-384 declared both fields on all ten fleet contracts and said in as many
 * words that nothing enforces them. This is that enforcement, and it is DERIVED
 * from the declaration rather than written per handler: `trpc.ts` derives every
 * procedure through {@link fleetAuthzFailure}, so a fleet command added
 * tomorrow is gated by whatever its contract declares, without anybody
 * remembering to add a check.
 *
 * ---------------------------------------------------------------------------
 * TWO GATES, IN ORDER, AND THE ORDER IS THE DECISION
 * ---------------------------------------------------------------------------
 *
 * 1. `roleFloor` — may this principal ATTEMPT the command at all? Compared
 *    against the INSTANCE account role (ADR 9 D1.4), not the capability role
 *    already on the transport. POD-384's reasoning, preserved verbatim because
 *    it is the part that matters: a floor is never a statement about which ROWS
 *    may be touched. Nine fleet contracts are `member` precisely so that D6 M1's
 *    OWNER column stays reachable, which leaves the real refusal here.
 *
 * 2. `machineVerb` — may this principal do THAT to THAT machine? Resolved
 *    through `machine-access.ts` against the machine's owner and its live grant
 *    edges.
 *
 * The floor runs first because it is the cheaper and coarser question, and
 * because a principal below the floor must not learn anything about the machine
 * it named. Reversing them would answer "unknown machine" versus "forbidden" to
 * someone who may not attempt the command at all.
 *
 * ---------------------------------------------------------------------------
 * INVISIBLE FAILS AS NONEXISTENT (D20 / readiness §3.1.2)
 * ---------------------------------------------------------------------------
 *
 * A machine the principal cannot SEE produces `NOT_FOUND` with the SAME message
 * a never-paired id produces — `machineAccessMessage('absent', …)`, the string
 * `MachinesService.requireAgent` already throws. Only INSIDE the `see` set does
 * a `FORBIDDEN` appear, which is what keeps the unauthorized/unreachable
 * distinction (M5) compatible with the consistent-error rule.
 */

import { FLEET_CONTRACTS, type FleetContractName } from '@podium/commands'
import { asMachineId, isAdminGrade, type MachineId, type UserRole } from '@podium/model'
import type { MachineVerb } from '@podium/protocol'
import { TRPCError } from '@trpc/server'
import type { ApiMachines } from '../../api-services'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import {
  canManageMachineCustody,
  checkMachineVerb,
  isMachineOwner,
  type MachineOwnershipIndex,
  machineAccessMessage,
  ownershipSnapshotFromMachines,
} from '../../machine-access'
import type { SessionStore } from '../../store'
import type { Context } from '../../trpc'
import { familyState } from '../derived-family'
import { storedMachineOwnership } from '../sessions/session-gate-rows'

// ---------------------------------------------------------------------------
// WHICH MACHINE a command is about — declared per command, never guessed
// ---------------------------------------------------------------------------

/**
 * What a fleet command's input says about its target machine.
 *
 * A CLOSED union rather than "read `input.machineId` if it is there", because
 * the three cases refuse differently and a missing key must not silently become
 * the permissive one. `machines.rename` names its machine in `id`, the repo and
 * discovery family in `machineId`, and `discovery.refreshRepos` names none at
 * all because it fans out over the whole fleet.
 */
export type FleetTarget =
  | { readonly kind: 'machine-pair'; readonly machineIds: readonly MachineId[] }
  /** A machine named by the caller. */
  | { readonly kind: 'machine'; readonly machineId: MachineId }
  /** The selector was omitted: the handler resolves `machines.defaultMachine()`,
   *  so that is what must be gated — not "nothing". */
  | { readonly kind: 'default' }
  /** The command touches every machine it can reach. The gate narrows the fan-out
   *  to the ones this principal holds the verb on rather than refusing outright. */
  | { readonly kind: 'fleet-wide' }
  /** The contract declares no `machineVerb` — there is no machine to gate.
   *  `machines.pairingCode` is the only one: no machine exists yet. */
  | { readonly kind: 'none' }

const named = (machineId: MachineId | undefined): FleetTarget =>
  machineId === undefined ? { kind: 'default' } : { kind: 'machine', machineId }

/**
 * The target of every fleet command, by name.
 *
 * `satisfies Record<FleetContractName, …>` is the load-bearing part: a command
 * added to the contract table with no entry here is a COMPILE ERROR, not an
 * ungated command. That is the same both-directions discipline `FLEET_COMMANDS`
 * uses, and it is what stops this table from being the place enforcement quietly
 * stops covering the family.
 */
export const FLEET_TARGETS = {
  'machines.setAssignment': (input: unknown) => named((input as { id: MachineId }).id),
  'machines.applyUpdate': (input: unknown) => named((input as { id: MachineId }).id),
  'machines.share': (input: unknown) => named((input as { id: MachineId }).id),
  'machines.unshare': (input: unknown) => named((input as { id: MachineId }).id),
  // The TARGET is the machine being given away, not the recipient. Reading
  // `newOwnerUserId` here would gate the caller against the wrong subject.
  'machines.transferOwnership': (input: unknown) => named((input as { id: MachineId }).id),
  // Same asymmetry as transfer: the target is the machine being adopted, never
  // the person it is being adopted FOR.
  'machines.supersede': (input: unknown): FleetTarget => {
    const pair = input as { id: MachineId; replacementId: MachineId }
    return { kind: 'machine-pair', machineIds: [pair.id, pair.replacementId] }
  },
  'machines.adopt': (input: unknown) => named((input as { id: MachineId }).id),
  'machines.revoke': (input: unknown) => named((input as { id: MachineId }).id),
  'machines.uninstall': (input: unknown) => named((input as { id: MachineId }).id),
  // A move to a machine is that machine's to manage; a move to Podium Cloud names no machine,
  // so the `admin` floor is its gate (POD-9041), and the effect checks `manage` on the host.
  'machines.moveServer': (input: unknown) =>
    (input as { hosted?: unknown }).hosted !== undefined
      ? ({ kind: 'none' } as FleetTarget)
      : named((input as { targetMachineId: MachineId }).targetMachineId),
  // No machine exists yet, so there is no owner column that could admit anyone —
  // the `admin` floor is the only gate, exactly as POD-384's rationale says.
  'machines.pairingCode': () => ({ kind: 'none' }) as FleetTarget,
  'repos.add': (input: unknown) => named((input as { machineId?: MachineId }).machineId),
  'repos.addMany': (input: unknown) => named((input as { machineId?: MachineId }).machineId),
  'repos.remove': (input: unknown) => named((input as { machineId?: MachineId }).machineId),
  'repos.setPrefix': (input: unknown) => named((input as { machineId?: MachineId }).machineId),
  'repos.setDefaultParentBranch': (input: unknown) =>
    named((input as { machineId?: MachineId }).machineId),
  'repos.cloneGithub': (input: unknown) => named((input as { machineId: MachineId }).machineId),
  'repos.createFolder': (input: unknown) => named((input as { machineId: MachineId }).machineId),
  'repos.createRepo': (input: unknown) => named((input as { machineId: MachineId }).machineId),
  'repos.renameFolder': (input: unknown) => named((input as { machineId: MachineId }).machineId),
  // Input is `z.void()`: it refreshes every online machine.
  'discovery.refreshRepos': () => ({ kind: 'fleet-wide' }) as FleetTarget,
  'discovery.scanFolder': (input: unknown) => named((input as { machineId?: MachineId }).machineId),
  'discovery.scanMachine': (input: unknown) => named((input as { machineId: MachineId }).machineId),
} satisfies Record<FleetContractName, (input: unknown) => FleetTarget>

// ---------------------------------------------------------------------------
// The floor
// ---------------------------------------------------------------------------

/**
 * Does this account grade satisfy the contract's floor?
 *
 * `undefined` is NOT a role: it means the principal has no readable, enabled
 * account, and it satisfies NO floor. That is the fail-closed arm and it is the
 * reason this takes `UserRole | undefined` rather than defaulting a missing row
 * to `member` somewhere upstream.
 */
export function roleSatisfiesFloor(role: UserRole | undefined, floor: 'admin' | 'member'): boolean {
  if (role === undefined) return false
  return floor === 'admin' ? isAdminGrade(role) : true
}

/**
 * The account role behind a principal, or `undefined` when there is none.
 *
 * A SYSTEM principal has no account and is deliberately treated as satisfying
 * every floor — the same carve-out `machineVerbsFor` makes, for the same reason:
 * it is constructed in-process only and is unreachable from every transport
 * (D21.2), while boot reconcile and the expiry sweeps genuinely have no human
 * behind them. It is handled by the caller below rather than by inventing a role
 * for it here, because "the steward is an admin" is exactly the service account
 * ADR 9 D8 S5 rejects.
 */
async function accountRoleOf(
  principal: CommandPrincipal,
  ctx: Context,
): Promise<UserRole | undefined> {
  const user = onBehalfOfUser(principal)
  if (user === null) return undefined
  return await familyState(ctx).store.users.roleOf(user)
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

export interface FleetAuthzDeps {
  principal: CommandPrincipal
  ownership: MachineOwnershipIndex
  role: UserRole | undefined
  /** `machines.defaultMachine()` — resolved lazily, so a command that names its
   *  machine never consults it. */
  defaultMachine: () => Promise<MachineId>
  /** Every machine id this principal might touch on a fleet-wide command. */
  allMachineIds: () => Promise<MachineId[]>
  machineName: (machineId: MachineId) => Promise<string | undefined>
  /** The custodian read from the durable manage edge. Null means explicitly
   * unowned; undefined means the machine itself is absent. */
  effectiveOwner: (machineId: MachineId) => Promise<string | null | undefined>
}

/**
 * The refusal for one command + input, or `undefined` to proceed.
 *
 * Returned rather than thrown so the decision is testable without a tRPC
 * request, and so the middleware has exactly one place that converts a decision
 * into an HTTP status.
 */
export async function fleetAuthzFailure(
  name: FleetContractName,
  input: unknown,
  deps: FleetAuthzDeps,
): Promise<TRPCError | undefined> {
  const contract = FLEET_CONTRACTS[name]
  const { policy } = contract

  // New enrollment is any signed-in member's, for their own custody (POD-6883):
  // the code carries the minter, so it can only ever enroll into theirs. The
  // member floor below still requires an enabled account. An agent never mints
  // a new machine. Client recovery stays an administrator's, and replacing a
  // retained identity its admin's or its personal grantee's; the handler also
  // checks the revoked state.
  if (name === 'machines.pairingCode') {
    const { replaceMachineId: target, clientRegistration } =
      (input as { replaceMachineId?: string; clientRegistration?: unknown } | undefined) ?? {}
    if (clientRegistration !== undefined && deps.role !== 'admin') {
      return new TRPCError({
        code: 'FORBIDDEN',
        message: 'machines.pairingCode client registration requires an admin account',
      })
    }
    if (!target && deps.principal.kind !== 'user') {
      return new TRPCError({
        code: 'FORBIDDEN',
        message: 'new enrollment requires a signed-in member',
      })
    }
    if (
      target &&
      deps.role !== 'admin' &&
      !isMachineOwner(deps.principal, asMachineId(target), deps.ownership)
    ) {
      return new TRPCError({
        code: 'FORBIDDEN',
        message:
          'machines.pairingCode requires an admin account or the replacement machine grantee',
      })
    }
  }

  if (name === 'machines.pairingCode' && deps.principal.kind === 'agent') {
    const target = (input as { replaceMachineId?: string } | undefined)?.replaceMachineId
    if (target)
      for (const link of [deps.principal.agentSessionId, ...deps.principal.chain]) {
        const allowed = deps.ownership.delegatedMachines?.(link)
        if (allowed !== undefined && !allowed.has(target)) {
          return new TRPCError({
            code: 'FORBIDDEN',
            message: 'replacement machine is outside the agent delegation',
          })
        }
      }
  }

  // 1 — the floor. A system principal is in-process only and has no account.
  if (deps.principal.kind !== 'system' && !roleSatisfiesFloor(deps.role, policy.roleFloor)) {
    return new TRPCError({
      code: 'FORBIDDEN',
      message: `${name} requires an ${policy.roleFloor} account`,
    })
  }

  // 2 — the verb. Absent means the contract places no work on owned compute.
  //
  // Read through `CommandPolicy` rather than off the union: `machineVerb` is the
  // one optional field in the shape (framework.ts: "only a contract that places
  // work on owned compute has one"), so the literal union of twelve policies has
  // members without the key. The narrowing is what the field's optionality MEANS
  // — it is not a cast around a missing declaration.
  const fleetPolicy = policy as {
    machineVerb?: MachineVerb
    machineSharingAuthority?: 'owner-or-admin'
    machineOwnerPrecondition?: 'unowned'
  }
  const verb = fleetPolicy.machineVerb
  if (verb === undefined) return undefined

  const target = (FLEET_TARGETS[name] as (i: unknown) => FleetTarget)(input)
  switch (target.kind) {
    case 'none':
      return undefined
    case 'machine-pair':
      for (const id of target.machineIds) {
        const refusal = await machineRefusal(id, verb, deps)
        if (refusal) return refusal
      }
      return undefined
    case 'machine': {
      const refusal = await machineRefusal(target.machineId, verb, deps)
      if (refusal) return refusal
      if (fleetPolicy.machineSharingAuthority === 'owner-or-admin') {
        return machineOwnerRefusal(target.machineId, deps)
      }
      if (fleetPolicy.machineOwnerPrecondition === 'unowned') {
        return await machineUnownedRefusal(target.machineId, deps)
      }
      return undefined
    }
    case 'default':
      return await machineRefusal(await deps.defaultMachine(), verb, deps)
    case 'fleet-wide': {
      // A fan-out is narrowed, not refused — EXCEPT when it would touch nothing,
      // which is a refusal the caller must be able to tell from "no daemons
      // online". A principal holding the verb on no machine at all is told the
      // same thing it would be told about any single machine it cannot see.
      const reachable = (await deps.allMachineIds()).filter((id) => mayUse(id, verb, deps))
      return reachable.length > 0
        ? undefined
        : new TRPCError({
            code: 'NOT_FOUND',
            message: machineAccessMessage('absent', '', undefined),
          })
    }
  }
}

const mayUse = (machineId: MachineId, verb: MachineVerb, deps: FleetAuthzDeps): boolean =>
  checkMachineVerb(deps.principal, machineId, deps.ownership, verb) === undefined

function machineOwnerRefusal(machineId: MachineId, deps: FleetAuthzDeps): TRPCError | undefined {
  const row = deps.ownership.rowFor(machineId)
  const human = onBehalfOfUser(deps.principal)
  if (!row || human === null) {
    return new TRPCError({
      code: 'NOT_FOUND',
      message: machineAccessMessage('absent', machineId, undefined),
    })
  }
  // The affirmative arm is the custody predicate, shared with the
  // projection that decides whether the panel OFFERS transfer reads the same
  // predicate, so a control can never render where this would refuse (POD-1495).
  return canManageMachineCustody(deps.principal, machineId, deps.ownership)
    ? undefined
    : new TRPCError({
        code: 'FORBIDDEN',
        message: 'only the machine owner or an admin may change sharing',
      })
}

/**
 * `machineOwnerPrecondition: 'unowned'` — refuse a machine that HAS an owner.
 *
 * The mirror image of {@link machineOwnerRefusal}, and it runs AFTER the verb
 * check rather than instead of it, so the ordering does the disclosure work: a
 * principal who cannot see the machine has already been refused absent-shaped
 * upstream, and nobody reaches this line without holding `see`. That is why this
 * refusal may name its reason where `machineOwnerRefusal` may not — the caller
 * demonstrably already knows the machine exists.
 *
 * THE OWNER IS READ FROM THE LEDGER, never from `ownership.rowFor` — see
 * {@link FleetAuthzDeps.effectiveOwner}. `null` (recorded as unowned, or a
 * recorded owner `userExists` no longer resolves) and `undefined` (never
 * recorded) are BOTH adoptable and are deliberately not distinguished here:
 * they differ in how the machine got here, not in whether anybody's claim is
 * being overridden, and in all three there is nobody to override.
 */
async function machineUnownedRefusal(
  machineId: MachineId,
  deps: FleetAuthzDeps,
): Promise<TRPCError | undefined> {
  const owner = await deps.effectiveOwner(machineId)
  if (owner === null || owner === undefined) return undefined
  return new TRPCError({
    code: 'FORBIDDEN',
    message: 'machine already has an owner — use transfer ownership',
  })
}

/** The fleet gate's verb check on one machine, for a write that names it:
 *  the generic machine record edits (POD-6644) use it as the commands did. */
export async function machineRefusal(
  machineId: MachineId,
  verb: MachineVerb,
  deps: FleetAuthzDeps,
): Promise<TRPCError | undefined> {
  const failure = checkMachineVerb(deps.principal, machineId, deps.ownership, verb)
  if (failure === undefined) return undefined
  const message = machineAccessMessage(failure, machineId, await deps.machineName(machineId))
  // Invisible and never-paired produce the SAME code and the SAME string.
  return failure === 'absent'
    ? new TRPCError({ code: 'NOT_FOUND', message })
    : new TRPCError({ code: 'FORBIDDEN', message })
}

/**
 * Build the gate's dependencies from a tRPC context.
 *
 * The principal is resolved HERE, at the transport seam, from the capability —
 * never from the input. `parentSessionOf` walks live `spawnedBy` rows so a
 * sub-agent's delegation chain roots at exactly one human (D16.2), which is the
 * same construction `sessionCommandCtx` uses; a second answer to "who is
 * calling" is what ADR 3 D7 exists to prevent.
 */
export async function fleetAuthzDeps(ctx: Context): Promise<FleetAuthzDeps> {
  // The capability's own workspace must be this registry's, and its human a
  // member here (POD-7558).
  // From rows (POD-8187, POD-8162): the api services' principals and machines.
  const state = familyState(ctx)
  const principal = await state.services.sessionPrincipals.principalFor(ctx.capability)
  return await fleetAuthzDepsFor(
    state.services.machines,
    principal,
    await accountRoleOf(principal, ctx),
  )
}

/**
 * The gate's dependencies for a principal the transport already resolved: the
 * sync write entry point's (POD-6417), which has no request. `role` is the
 * account's role NOW (ADR 3 D16).
 */
/** What the gate reads of the machines: `ApiServices.machines` (rows and the machine ports). */
export type FleetAuthzMachines = Pick<
  ApiMachines,
  'ownershipRows' | 'grantsForMachines' | 'defaultMachine' | 'effectiveOwner'
>

export async function fleetAuthzDepsFor(
  machines: FleetAuthzMachines,
  principal: CommandPrincipal,
  role: UserRole | undefined,
): Promise<FleetAuthzDeps> {
  return {
    principal,
    ownership: await ownershipSnapshotFromMachines(machines),
    role,
    defaultMachine: async () => await machines.defaultMachine(),
    allMachineIds: async () => (await machines.ownershipRows()).map((row) => row.id),
    machineName: async (machineId) =>
      (await machines.ownershipRows()).find((r) => r.id === machineId)?.name,
    effectiveOwner: async (machineId) => await machines.effectiveOwner(machineId),
  }
}

/**
 * The gate's dependencies from the stored machines and grants alone (POD-8161): what an effect
 * record's target check decides on in any process. Its command names its machine, so the
 * default machine (an online choice, the machine process's) is never asked for.
 */
export async function fleetAuthzDepsFromRows(
  store: Pick<SessionStore, 'machines' | 'grants'>,
  principal: CommandPrincipal,
  role: UserRole | undefined,
): Promise<FleetAuthzDeps> {
  const rows = async () => await store.machines.listMachines()
  return {
    principal,
    ownership: await storedMachineOwnership(store),
    role,
    defaultMachine: async () => {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'name the machine' })
    },
    allMachineIds: async () => (await rows()).map((row) => row.id),
    machineName: async (machineId) => (await rows()).find((r) => r.id === machineId)?.name,
    effectiveOwner: async (machineId) =>
      (await store.machines.getMachine(machineId))
        ? await store.machines.custodian(machineId)
        : undefined,
  }
}

/** The `use` predicate for a fleet-wide fan-out, so the command touches only the
 *  machines the principal may actually place work on. */
export function fleetUsePredicate(deps: FleetAuthzDeps, verb: MachineVerb) {
  return (machineId: MachineId): boolean => mayUse(machineId, verb, deps)
}
