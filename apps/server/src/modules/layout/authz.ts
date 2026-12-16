/**
 * LIVE GATE FOR LAYOUT COMMANDS (POD-1350 / POD-402 review gap 1).
 *
 * The contracts declare `roleFloor: 'member'` and apply-time reauthorization.
 * Until this module existed, `layout/trpc.ts` only called `onBehalfOfUser` and
 * wrote — a disabled or below-floor principal who still resolved to a human
 * reached the store. This gate reads the contract's own floor LIVE (no cached
 * capability snapshot) and refuses before any handler runs.
 */

import { LAYOUT_CONTRACTS, type LayoutContractName } from '@podium/commands'
import type { UserId, UserRole } from '@podium/model'
import { TRPCError } from '@trpc/server'
import { type CommandPrincipal, onBehalfOfUser } from '../../command-principal'
import type { Context } from '../../trpc'
import { type FamilyState, familyState } from '../derived-family'

export interface LayoutAuthzDeps {
  readonly principal: CommandPrincipal
  /** Live account role, or undefined when there is no human / disabled account. */
  readonly role: UserRole | undefined
}

/** A support grant (POD-8549) ranks below every floor: it reads, and holds no role. */
const ROLE_RANK: Record<UserRole, number> = { support: 0, member: 1, admin: 2 }

function roleSatisfiesFloor(role: UserRole | undefined, floor: 'member' | 'admin'): boolean {
  if (role === undefined) return false
  return ROLE_RANK[role] >= ROLE_RANK[floor]
}

function isLayoutCommand(name: string): name is LayoutContractName {
  return Object.hasOwn(LAYOUT_CONTRACTS, name)
}

/**
 * Refusal for one layout command, or undefined to proceed. Returned rather than
 * thrown so the decision is testable without a tRPC request.
 */
export function layoutAuthzFailure(name: string, deps: LayoutAuthzDeps): TRPCError | undefined {
  if (!isLayoutCommand(name)) {
    return new TRPCError({ code: 'FORBIDDEN', message: `${name} is not a layout command` })
  }
  const { policy } = LAYOUT_CONTRACTS[name]
  if (deps.principal.kind === 'system') return undefined
  if (roleSatisfiesFloor(deps.role, policy.roleFloor)) return undefined
  return new TRPCError({
    code: 'FORBIDDEN',
    message: `${name} requires an ${policy.roleFloor} account`,
  })
}

/** Resolve principal + live role from family state (never from payload). */
export async function layoutAuthzDepsOf(state: FamilyState): Promise<LayoutAuthzDeps> {
  // The capability's own workspace must be this registry's, and its human a
  // member here (POD-7558).
  // From rows (POD-8187): the api services' principals and the data composition's store.
  const current = state.principal
  const principal =
    current.kind === 'system'
      ? current
      : await state.services.sessionPrincipals.principalFor(current.capability)
  const user = onBehalfOfUser(principal)
  return {
    principal,
    role: user === null ? undefined : await state.store.users.roleOf(user),
  }
}

/** Resolve principal + live role from a tRPC context (never from payload). */
export async function layoutAuthzDeps(ctx: Context): Promise<LayoutAuthzDeps> {
  return await layoutAuthzDepsOf(familyState(ctx))
}

/** Human the write belongs to, or null (system / no on-behalf-of). */
export function layoutActor(deps: LayoutAuthzDeps): UserId | null {
  return onBehalfOfUser(deps.principal)
}
