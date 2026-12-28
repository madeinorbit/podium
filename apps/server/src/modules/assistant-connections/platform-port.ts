/**
 * WHAT A HOSTED PLATFORM'S SIGN-IN SERVER ASKS ABOUT AN ASSISTANT (POD-9275).
 *
 * The platform signs the assistants' tokens (PDM-542): `sub` is the ACCOUNT, `podium_ws` the
 * workspace, `podium_connection` the connection, `client_id` the client. The connection itself
 * is a row of the workspace. This file is the one place where an account becomes a member for
 * an assistant: through the membership as it is now, never by making or claiming one.
 *
 * It works in any process that can load the workspace's data: the platform names the workspace,
 * the workspace host loads it and holds it for the call.
 */

import type { AssistantConnectionId, UserId, WorkspaceId } from '@podium/model'
import { asUserId, AssistantConnectionId as ConnectionIdSchema } from '@podium/model'
import type { DataComposition } from '../../workspace-composition'
import { HostRefusal, type HostRefusalCode, type WorkspaceHost } from '../../workspace-host'
import {
  type ConnectRefusalReason,
  connectionName,
  REVOKED_REFUSAL,
  type ResolvedConnection,
} from './service'

/** The hosted plugin's port, `PodiumPluginHooks.assistantConnections`. */
export interface PluginAssistantConnections {
  /**
   * The account allowed this client for this workspace: its live connection there, made when
   * there is none. After a revoke it is a new id. Call it once per consent,
   * from the consent's own answer.
   */
  connect(input: {
    readonly workspaceId: WorkspaceId
    readonly accountId: string
    readonly clientId: string
    /** The name the client registered with. */
    readonly clientName: string
    /**
     * What the person called it on the consent page, only when they changed the prefilled name
     * (POD-9320). Absent, a connection that is live already keeps the name it has.
     */
    readonly name?: string
    /**
     * What the person chose on the consent page: `true`, it sees and steers their tasks in the
     * workspace; `false`, only the tasks it starts. It holds for a live connection too. Absent,
     * nobody was asked: a new connection reaches only what it starts, a live one keeps its reach.
     */
    readonly allTasks?: boolean
  }): Promise<PluginConnectOutcome>
  /**
   * What the account's live connection of this client is called and reaches now, for the consent
   * page to show before anyone allows anything (POD-9320). It writes nothing. `undefined`: there
   * is no live connection, the account is no active member, or the workspace does not exist or is
   * deleted. THROWS when that cannot be known now, as {@link isLive} does: then show neither
   * choice as the present one.
   */
  current(input: {
    readonly workspaceId: WorkspaceId
    readonly accountId: string
    readonly clientId: string
  }): Promise<{ readonly name: string; readonly allTasks: boolean } | undefined>
  /**
   * Is the connection live, for this account and this client, and is the account an active
   * member? Never keep the answer: it is how a revoke takes effect. False for a workspace that
   * does not exist or is deleted. One that is suspended or cannot be loaded right now THROWS
   * (`HostRefusal`), and so do memberships that cannot be read (`MembershipUnavailable`): answer "try again" and leave the tokens as they are, since a refused
   * refresh would make the assistant ask its person to connect again.
   */
  isLive(input: {
    readonly workspaceId: WorkspaceId
    readonly connectionId: string
    readonly accountId: string
    readonly clientId: string
  }): Promise<boolean>
}

export type PluginConnectOutcome =
  | { readonly ok: true; readonly connectionId: AssistantConnectionId }
  | {
      readonly ok: false
      readonly reason: ConnectRefusalReason | 'workspace-unavailable'
      /** One sentence for the person on the consent page. */
      readonly message: string
    }

/** What `PodiumPlugin.onAssistantConnectionEnded` is told. */
export interface AssistantConnectionEnded {
  readonly workspaceId: WorkspaceId
  readonly connectionId: AssistantConnectionId
}

/** The workspace's parts an assistant's account and token are checked with. */
export type AssistantWorkspace = Pick<DataComposition, 'store' | 'identity' | 'services'>

/**
 * The active member this account is in the workspace, or `undefined`. The membership, read where
 * it is kept, names the member; the member row gives the role. The row's own account id decides
 * nothing: a workspace moved from another server can miss it (POD-9311). A support grant is no
 * membership to act with.
 */
export async function memberOfAccount(
  workspace: Pick<AssistantWorkspace, 'store'>,
  accountId: string,
): Promise<UserId | undefined> {
  const row = await workspace.store.users.activeMemberOfAccount(accountId)
  return row && row.role !== 'support' ? asUserId(row.id) : undefined
}

/** What a verified access token says about who is calling. */
export interface AssistantTokenClaims {
  /** `podium_connection`. */
  readonly connectionId: string
  /** `sub`: the account, not the member. */
  readonly accountId: string
  /** `client_id`. */
  readonly clientId: string
}

/** The connection a token names, if it is live and its account and client are the token's. */
async function liveConnectionOf(
  workspace: AssistantWorkspace,
  claims: AssistantTokenClaims,
): Promise<AssistantConnectionId | undefined> {
  const id = ConnectionIdSchema.safeParse(claims.connectionId)
  if (!id.success) return undefined
  const member = await memberOfAccount(workspace, claims.accountId)
  if (member === undefined) return undefined
  const live = await workspace.services.assistantConnections.isLive({
    id: id.data,
    member,
    clientId: claims.clientId,
  })
  return live ? id.data : undefined
}

/**
 * THE ENDPOINT'S CHECK ON EVERY CALL, after it verified the token's signature, audience and
 * expiry: the connection is live, it is this account's and this client's, the account is an
 * active member, and the connection is not paused. The answer is the principal to run the call as.
 * It is the same question every later act of the connection asks (POD-9295).
 */
export async function principalOfToken(
  workspace: AssistantWorkspace,
  claims: AssistantTokenClaims,
): Promise<ResolvedConnection> {
  const id = ConnectionIdSchema.safeParse(claims.connectionId)
  if (!id.success) return REVOKED_REFUSAL
  return await workspace.services.assistantConnections.resolvePrincipal(id.data, claims)
}

const refusedWith = (error: unknown, codes: readonly HostRefusalCode[]): boolean =>
  error instanceof HostRefusal && codes.includes(error.code)

/** There is no such workspace, now or later. */
const GONE = ['workspace_not_served', 'workspace_deleted'] as const

/** The port over this process's workspaces. */
export function pluginAssistantConnections(
  host: Pick<WorkspaceHost<DataComposition>, 'acquire'>,
): PluginAssistantConnections {
  const within = async <T>(
    id: WorkspaceId,
    run: (workspace: DataComposition) => Promise<T>,
  ): Promise<T> => {
    const held = await host.acquire(id, 'request')
    try {
      return await run(held.workspace)
    } finally {
      held.release()
    }
  }
  return {
    connect: async ({ workspaceId, accountId, clientId, clientName, name, allTasks }) => {
      try {
        return await within(workspaceId, async (workspace): Promise<PluginConnectOutcome> => {
          let member = await memberOfAccount(workspace, accountId)
          if (member === undefined) {
            // Someone who joined a moment ago: apply the memberships not applied here yet.
            await workspace.identity.workspace.catchUp()
            member = await memberOfAccount(workspace, accountId)
          }
          if (member === undefined) {
            return {
              ok: false,
              reason: 'not-a-member',
              message: 'You are not a member of this workspace.',
            }
          }
          const outcome = await workspace.services.assistantConnections.connect(member, {
            clientId,
            clientName,
            ...(name === undefined ? {} : { name }),
            ...(allTasks === undefined ? {} : { allTasks }),
          })
          return outcome.ok ? { ok: true, connectionId: outcome.connection.id } : outcome
        })
      } catch (error) {
        if (!refusedWith(error, [...GONE, 'workspace_suspended'])) throw error
        return {
          ok: false,
          reason: 'workspace-unavailable',
          message: 'This workspace is not available.',
        }
      }
    },
    current: async ({ workspaceId, accountId, clientId }) => {
      try {
        return await within(workspaceId, async (workspace) => {
          const member = await memberOfAccount(workspace, accountId)
          const live =
            member && (await workspace.services.assistantConnections.liveOf(member, clientId))
          return live ? { name: connectionName(live), allTasks: live.allTasks } : undefined
        })
      } catch (error) {
        if (refusedWith(error, GONE)) return undefined
        throw error
      }
    },
    isLive: async ({ workspaceId, ...claims }) => {
      try {
        return await within(
          workspaceId,
          async (workspace) => (await liveConnectionOf(workspace, claims)) !== undefined,
        )
      } catch (error) {
        if (refusedWith(error, GONE)) return false
        throw error
      }
    },
  }
}
