/**
 * WORKSPACES LOADED ON DEMAND IN A CORE TEST PROCESS (POD-8102): the settings and the operations
 * of `core-test-workspaces.ts`, without its imports, for the cluster in the test runner.
 */

import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import type { WorkspaceHostCounts } from '../workspace-host'

/** The workspaces a Core provisions and loads on demand, from its environment; none: unset. */
export const ON_DEMAND_WORKSPACES_ENV = 'PODIUM_CORE_TEST_WORKSPACES'
/** How long a loaded workspace with no hold stays loaded in such a Core. */
export const ON_DEMAND_IDLE_DROP_MS_ENV = 'PODIUM_CORE_TEST_IDLE_DROP_MS'

export function onDemandWorkspaces(env: NodeJS.ProcessEnv): readonly WorkspaceId[] | undefined {
  const named = env[ON_DEMAND_WORKSPACES_ENV]
  if (named === undefined || named === '') return undefined
  return named.split(',').map((id) => asWorkspaceId(id))
}

export type CoreWorkspaceOp =
  /**
   * A member of the workspace, invited by the host and accepted. A new account (no `accountId`)
   * also gets a browser sign-in: its cookie.
   */
  | {
      op: 'member'
      workspaceId: string
      name: string
      role: 'admin' | 'member'
      accountId?: string
    }
  /**
   * End a device sign-in through the workspace's identity, as a sign-out does: its sockets close
   * here at once, and every other process learns it from the member-access wake-ups.
   */
  | { op: 'signOut'; workspaceId: string; signInId: string }
  /** Disable a member of the workspace, as its administrator does. */
  | { op: 'disableMember'; workspaceId: string; memberId: string }
  /** A pairing code of the workspace's first administrator, minted by its live registry here. */
  | { op: 'pairingCode'; workspaceId: string }
  /** A shell session of the workspace on `machineId`, created by its live registry here. */
  | { op: 'createSession'; workspaceId: string; machineId: string }
  /** What this process holds now. */
  | { op: 'hosts' }

export interface CoreWorkspaceHosts {
  readonly data: WorkspaceHostCounts & { readonly ids: readonly string[] }
  readonly live: (WorkspaceHostCounts & { readonly ids: readonly string[] }) | null
  /** `SessionRegistry` objects this process has built since it started. */
  readonly registriesConstructed: number
  /** Recovery passes run by each live composition, by workspace. */
  readonly recoveryPasses: Readonly<Record<string, number>>
}
