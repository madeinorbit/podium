/**
 * A SUSPENDED OR DELETED WORKSPACE IN EVERY PROCESS (POD-8491; POD-7368 decided the answers).
 *
 * Three parts, each process wires them to its own hosts:
 *
 * - THE ADMISSION (`WorkspaceLifecycle.admission`): a host asks it before each load, so a
 *   suspended workspace is never loaded; its refusal (`workspace_suspended`,
 *   `workspace_deleted`) reaches the edge.
 * - THE MEMBERSHIP TEST ({@link accountMemberTest}): the edge tells only a member why the
 *   workspace is refused. One indexed read of the workspace's member row by the account the
 *   request's sign-in names; no store is opened for it and no composition is loaded.
 * - THE FOLLOWER ({@link followSuspensions}): a suspension that lands on a workspace this
 *   process holds drains it, at the `workspace-state` wake-up; after the listener reconnects,
 *   every workspace held is read once (a signal sent while nobody listened is gone). No timer.
 */
import type { ConnectionFacts, CredentialOperations, IdentityCore } from '@podium/identity'
import { createLogger } from '@podium/logger'
import type { WorkspaceId } from '@podium/model'
import type { MemberRefusal } from './identity/member-of-request'
import type { WorkspaceWakeUps } from './store/workspace-wake-up'
import type { WorkspaceState } from './workspace-lifecycle'
import { stateRefusal } from './workspace-lifecycle'

const log = createLogger('server:workspace-suspension')

/** What the membership test answers: a member, or why the caller is nobody here. */
export type AccountMembership = MemberRefusal | { readonly kind: 'member' }

/**
 * THE MEMBERSHIP TEST (POD-7368): the account of the request's sign-in, then whether it has an
 * active member row in `id`. A request with no sign-in is `unauthenticated`.
 */
export function accountMemberTest(deps: {
  readonly credentials: Pick<CredentialOperations, 'resolve'>
  readonly factsOf: (request: Request) => ConnectionFacts
  readonly activeMemberOfAccount: (id: WorkspaceId, accountId: string) => Promise<boolean>
}): (request: Request, id: WorkspaceId) => Promise<AccountMembership> {
  return async (request, id) => {
    const resolution = await deps.credentials.resolve(request, deps.factsOf(request))
    if (resolution.kind === 'https_required') return { kind: 'https_required' }
    if (resolution.kind !== 'device-sign-in') return { kind: 'unauthenticated' }
    return (await deps.activeMemberOfAccount(id, resolution.accountId))
      ? { kind: 'member' }
      : { kind: 'not-a-member', accountId: resolution.accountId }
  }
}

/** Why a held workspace must go, from its state; undefined while it may stay. */
export function drainReasonOf(state: WorkspaceState): 'suspended' | 'deleted' | undefined {
  const refused = stateRefusal(state)
  if (refused === undefined) return undefined
  return refused.refused === 'workspace_deleted' ? 'deleted' : 'suspended'
}

export interface SuspensionFollowerOptions {
  readonly wakeUps: Pick<WorkspaceWakeUps, 'subscribeWorkspaceState'>
  readonly statesOf: (ids: readonly WorkspaceId[]) => Promise<Map<WorkspaceId, WorkspaceState>>
  /** Every workspace any host of this process has, loading, serving or draining. */
  readonly present: () => readonly WorkspaceId[]
  /** Drain `id` from every host of the process, the live host first. */
  readonly drain: (id: WorkspaceId, reason: 'suspended' | 'deleted') => Promise<void>
}

/**
 * Follow the `workspace-state` signal for the workspaces this process holds: a workspace whose
 * state now refuses it is drained. Returns the unsubscribe.
 */
export function followSuspensions(options: SuspensionFollowerOptions): () => void {
  const check = async (ids: readonly WorkspaceId[]): Promise<void> => {
    if (ids.length === 0) return
    const states = await options.statesOf(ids)
    await Promise.all(
      ids.map(async (id) => {
        const state = states.get(id)
        const reason = state === undefined ? undefined : drainReasonOf(state)
        if (reason === undefined) return
        log.info('a suspension landed on a workspace held here: draining it', {
          workspaceId: id,
          reason,
        })
        await options.drain(id, reason)
      }),
    )
  }
  return options.wakeUps.subscribeWorkspaceState((workspaceId) => {
    const present = options.present()
    // A signal names its workspace; a reconnect names none: then every workspace held here.
    const ids =
      workspaceId === undefined ? present : present.includes(workspaceId) ? [workspaceId] : []
    void check(ids).catch((err: unknown) =>
      log.warn('reading or draining a suspended workspace failed', { workspaceId, err }),
    )
  })
}

/**
 * The edge options of a process whose accounts are shared (hosted): the identity core's member
 * gate, and (POD-8491) the membership test of a suspended workspace where the core offers the
 * account-level sign-in.
 */
export function sharedIdentityEdge(
  core: Pick<IdentityCore, 'workspace'> & Partial<Pick<IdentityCore, 'credentials'>>,
  factsOf: (request: Request) => ConnectionFacts,
  activeMemberOfAccount: (id: WorkspaceId, accountId: string) => Promise<boolean>,
): {
  sharedIdentity: { core: Pick<IdentityCore, 'workspace'>; factsOf: typeof factsOf }
  accountMember?: (request: Request, id: WorkspaceId) => Promise<AccountMembership>
} {
  return {
    sharedIdentity: { core, factsOf },
    ...(core.credentials
      ? {
          accountMember: accountMemberTest({
            credentials: core.credentials,
            factsOf,
            activeMemberOfAccount,
          }),
        }
      : {}),
  }
}
