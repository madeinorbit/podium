/**
 * THE JOIN — the assistant-connection contracts (L1) paired with the
 * Settings calls that implement them (L3), per ADR 3 D1 (POD-6317).
 *
 * Ownership is the service's: `updateRepos`, `updateProfile` and `revoke` take
 * the asking member and refuse another member's connection as unknown. This
 * file adds the two checks a Settings write needs on top: the caller is a
 * PERSON (an agent session is refused, as for agent profiles), and the values
 * name things that exist (registered repos, an existing profile).
 */

import {
  type AnyCommandContract,
  ASSISTANT_CONNECTION_CONTRACT_NAMES,
  ASSISTANT_CONNECTION_CONTRACTS,
  type AssistantConnectionContractName,
  registryClassificationErrors,
  type TransportTag,
} from '@podium/commands'
import type { AssistantConnectionId, UserId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { z } from 'zod'
import type { AgentProfileService } from '../agent-profiles/service'
import type { FamilyState } from '../derived-family'
import {
  AssistantConnectionNotFound,
  type AssistantConnectionRecord,
  type AssistantConnectionService,
} from './service'

/** Who is asking: identity only. `actorSessionId` set = an agent session. */
export interface AssistantConnectionCaller {
  readonly userId: UserId
  readonly actorSessionId: string | null
}

/** Exactly what the assistant-connection family reaches, named. */
export interface AssistantConnectionState {
  readonly connections: AssistantConnectionService
  readonly profiles: Pick<AgentProfileService, 'find'>
  /** The registered repo paths: what an assistant's tasks may be filed in. */
  readonly repoPaths: () => Promise<readonly string[]>
  readonly caller: AssistantConnectionCaller
}

/**
 * One connection as Settings shows it. The row minus what the page has no use
 * for (`memberId` is always the caller, `revokedAt` is always null: a revoked
 * connection is not listed). The home issue is an id; the page reads the issue
 * itself from the pool, so its title and state are never copied here.
 */
export interface AssistantConnectionView {
  readonly id: AssistantConnectionId
  readonly clientId: string
  readonly clientName: string
  readonly homeIssueId: string
  readonly repos: readonly string[] | null
  readonly agentProfileId: string | null
  readonly createdAt: string
  readonly lastUsedAt: string | null
}

export function connectionView(row: AssistantConnectionRecord): AssistantConnectionView {
  return {
    id: row.id,
    clientId: row.clientId,
    clientName: row.clientName,
    homeIssueId: row.homeIssueId,
    repos: row.repos,
    agentProfileId: row.agentProfileId,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  }
}

/** The people-only rule: an agent session may not change what an assistant reaches. */
export function requirePerson(caller: AssistantConnectionCaller): UserId {
  if (caller.actorSessionId !== null) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Assistant connections are managed by people in Settings, not by agent sessions.',
    })
  }
  return caller.userId
}

/** An unknown or someone else's connection: one answer for both. */
async function asTrpcError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof AssistantConnectionNotFound) {
      throw new TRPCError({ code: 'NOT_FOUND', message: error.message })
    }
    throw error
  }
}

type InputOf<N extends AssistantConnectionContractName> = z.infer<
  (typeof ASSISTANT_CONNECTION_CONTRACTS)[N]['input']
>

export async function updateConnection(
  state: AssistantConnectionState,
  input: InputOf<'update'>,
): Promise<AssistantConnectionView> {
  const member = requirePerson(state.caller)
  return await asTrpcError(async () => {
    // Validate both values before writing either, so a bad profile does not
    // leave a half-applied edit.
    let repos: readonly string[] | null | undefined = input.repos
    if (repos != null) {
      const known = new Set(await state.repoPaths())
      const unknown = repos.filter((path) => !known.has(path.trim()))
      if (unknown.length > 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Not a registered repo: ${unknown.join(', ')}`,
        })
      }
      repos = repos.map((path) => path.trim())
    }
    let profileId: string | null | undefined = input.agentProfile
    if (profileId != null) {
      const profile = await state.profiles.find(profileId)
      if (!profile) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: `No agent profile "${profileId}"` })
      }
      profileId = profile.id
    }
    let row: AssistantConnectionRecord | undefined
    if (repos !== undefined) {
      row = await state.connections.updateRepos(member, input.id, repos)
    }
    if (profileId !== undefined) {
      row = await state.connections.updateProfile(member, input.id, profileId)
    }
    if (!row) {
      // Nothing to change: still answer only for the member's own connection.
      const current = await state.connections.get(input.id)
      if (!current || current.memberId !== member) throw new AssistantConnectionNotFound(input.id)
      row = current
    }
    return connectionView(row)
  })
}

export async function revokeConnection(
  state: AssistantConnectionState,
  input: InputOf<'revoke'>,
): Promise<{ id: AssistantConnectionId; revokedAt: string | null }> {
  const member = requirePerson(state.caller)
  return await asTrpcError(async () => {
    const row = await state.connections.revoke(member, input.id)
    return { id: row.id, revokedAt: row.revokedAt }
  })
}

export type AssistantConnectionHandler<In, Out> = (
  state: AssistantConnectionState,
  input: In,
) => Out

export interface AssistantConnectionCommand {
  readonly contract: AnyCommandContract
  // Heterogeneous table: each entry's input type is pinned by its own contract
  // through the `satisfies` below.
  // biome-ignore lint/suspicious/noExplicitAny: see above
  readonly handler: AssistantConnectionHandler<any, unknown>
}

export const ASSISTANT_CONNECTION_COMMANDS_TRPC = {
  update: {
    contract: ASSISTANT_CONNECTION_CONTRACTS.update,
    handler: updateConnection satisfies AssistantConnectionHandler<InputOf<'update'>, unknown>,
  },
  revoke: {
    contract: ASSISTANT_CONNECTION_CONTRACTS.revoke,
    handler: revokeConnection satisfies AssistantConnectionHandler<InputOf<'revoke'>, unknown>,
  },
} as const satisfies Record<AssistantConnectionContractName, AssistantConnectionCommand>

export type AssistantConnectionCommandName = keyof typeof ASSISTANT_CONNECTION_COMMANDS_TRPC

export const isAssistantConnectionCommand = (
  name: string,
): name is AssistantConnectionCommandName => Object.hasOwn(ASSISTANT_CONNECTION_COMMANDS_TRPC, name)

/** ADR 3 D3, default-closed. */
export function isAssistantConnectionCommandExposedOn(
  name: string,
  transport: TransportTag,
): boolean {
  if (!isAssistantConnectionCommand(name)) return false
  return ASSISTANT_CONNECTION_COMMANDS_TRPC[name].contract.exposure.includes(transport)
}

export const assistantConnectionCommandsOn = (
  transport: TransportTag,
): AssistantConnectionCommandName[] =>
  ASSISTANT_CONNECTION_CONTRACT_NAMES.filter((n) =>
    isAssistantConnectionCommandExposedOn(n, transport),
  )

export const assistantConnectionRegistryClassificationErrors = (): string[] =>
  registryClassificationErrors(
    Object.values(ASSISTANT_CONNECTION_COMMANDS_TRPC).map((c) => c.contract),
  )

/** The service, the two lookups a write validates against, and WHO is asking. */
export function selectAssistantConnectionState(state: FamilyState): AssistantConnectionState {
  return {
    connections: state.modules.assistantConnections,
    profiles: state.modules.agentProfiles,
    repoPaths: async () => [...new Set(await state.repos.list())],
    caller: { userId: state.caller.userId, actorSessionId: state.caller.actorSessionId ?? null },
  }
}
