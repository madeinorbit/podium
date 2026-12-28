/**
 * THE JOIN: the assistant-connection contracts (L1) and the Settings calls behind them
 * (POD-9275), per ADR 3 D1.
 *
 * Ownership is the service's: it changes the asking member's own live connection and answers
 * any other id as unknown. This file adds what a Settings write needs on top: the caller is a
 * person ({@link humanOnly}: an agent session may not widen what an assistant reaches), and the
 * values name things that exist.
 */

import {
  type AnyCommandContract,
  ASSISTANT_CONNECTION_CONTRACT_NAMES,
  ASSISTANT_CONNECTION_CONTRACTS,
  type AssistantConnectionContractName,
  registryClassificationErrors,
  type TransportTag,
} from '@podium/commands'
import type { AssistantConnectionId, RepoId, UserId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { z } from 'zod'
import type { AgentProfileService } from '../agent-profiles/service'
import type { PlainTargetCheck } from '../plain-command/entry'
import { repoNames } from './repo-names'
import {
  AssistantConnectionNotFound,
  type AssistantConnectionRecord,
  type AssistantConnectionService,
  connectionName,
} from './service'
import type { SignInState } from './sign-ins'

/** Exactly what the assistant-connection family reaches, named. */
export interface AssistantConnectionState {
  readonly connections: Pick<
    AssistantConnectionService,
    'list' | 'updatePolicy' | 'revoke' | 'signInsOf' | 'namesOf'
  >
  readonly profiles: Pick<AgentProfileService, 'find'>
  /** The registered repositories the caller may work in. */
  readonly repos: () => Promise<
    readonly { readonly repoId: RepoId | null; readonly path: string }[]
  >
  readonly member: UserId
  /** Throws FORBIDDEN unless the caller is a person. */
  readonly requirePerson: () => void
}

/** One connection as Settings shows it. */
export interface AssistantConnectionView {
  readonly id: AssistantConnectionId
  readonly clientId: string
  /** What to call it: its person's name for it, else the registered one. */
  readonly name: string
  /** The name the client registered with, shown beside a name of the person's own. */
  readonly clientName: string
  readonly repos: readonly RepoId[] | null
  readonly agentProfileId: string | null
  readonly createdAt: string
  readonly lastUsedAt: string | null
  /** It sees and steers its person's tasks; else only those it started. */
  readonly allTasks: boolean
  readonly paused: boolean
}

/** A connection in the list: what is stored, and whether its sign-in still works. */
export interface AssistantConnectionListed extends AssistantConnectionView {
  readonly signIn: SignInState
}

/** What an assistant is called, for a task it created. */
export interface AssistantName {
  readonly id: AssistantConnectionId
  readonly name: string
}

/** A repository the allowlist may name: one entry however many machines have it. */
export interface AssistantRepoChoice {
  readonly id: RepoId
  readonly name: string
}

export const connectionView = (row: AssistantConnectionRecord): AssistantConnectionView => ({
  id: row.id,
  clientId: row.clientId,
  name: connectionName(row),
  clientName: row.clientName,
  repos: row.repos,
  agentProfileId: row.agentProfileId,
  createdAt: row.createdAt,
  lastUsedAt: row.lastUsedAt,
  allTasks: row.allTasks,
  paused: row.pausedAt !== null,
})

/** The caller's live connections, each with the state of its sign-in. */
export async function listConnections(
  state: Pick<AssistantConnectionState, 'connections' | 'member'>,
): Promise<AssistantConnectionListed[]> {
  const rows = await state.connections.list(state.member)
  const signIns = await state.connections.signInsOf(rows.map((row) => row.id))
  return rows.map((row) => ({
    ...connectionView(row),
    signIn: signIns.get(row.id) ?? { state: 'unknown' },
  }))
}

/** The repositories the caller may work in, each once, named by its folder. */
export async function repoChoices(
  repos: AssistantConnectionState['repos'],
): Promise<AssistantRepoChoice[]> {
  const pathOf = new Map<RepoId, string>()
  for (const repo of await repos()) {
    if (repo.repoId !== null && !pathOf.has(repo.repoId)) pathOf.set(repo.repoId, repo.path)
  }
  const names = repoNames([...pathOf.values()])
  return [...pathOf].map(([id, path]) => ({ id, name: names.get(path) ?? path }))
}

/** Only a person, never an agent session acting for one. */
export const humanOnly: PlainTargetCheck = (principal) => principal.kind === 'user'

const asTrpcError = (error: unknown): never => {
  if (error instanceof AssistantConnectionNotFound) {
    throw new TRPCError({ code: 'NOT_FOUND', message: error.message })
  }
  throw error
}

type InputOf<N extends AssistantConnectionContractName> = z.infer<
  (typeof ASSISTANT_CONNECTION_CONTRACTS)[N]['input']
>

export async function updateConnection(
  state: AssistantConnectionState,
  input: InputOf<'update'>,
): Promise<AssistantConnectionView> {
  if (input.repos != null) {
    const known = new Set((await repoChoices(state.repos)).map((repo) => repo.id))
    const unknown = input.repos.filter((id) => !known.has(id))
    if (unknown.length > 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Not a repository of this workspace: ${unknown.join(', ')}`,
      })
    }
  }
  let agentProfileId = input.agentProfile
  if (agentProfileId != null) {
    const profile = await state.profiles.find(agentProfileId)
    if (!profile) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: `No agent profile "${agentProfileId}"` })
    }
    agentProfileId = profile.id
  }
  const row = await state.connections
    .updatePolicy(state.member, input.id, {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.repos === undefined ? {} : { repos: input.repos }),
      ...(agentProfileId === undefined ? {} : { agentProfileId }),
      ...(input.allTasks === undefined ? {} : { allTasks: input.allTasks }),
      ...(input.paused === undefined ? {} : { paused: input.paused }),
    })
    .catch(asTrpcError)
  return connectionView(row)
}

export async function revokeConnection(
  state: AssistantConnectionState,
  input: InputOf<'revoke'>,
): Promise<{ id: AssistantConnectionId; revokedAt: string | null }> {
  const row = await state.connections.revoke(state.member, input.id).catch(asTrpcError)
  return { id: row.id, revokedAt: row.revokedAt }
}

export type AssistantConnectionHandler<In, Out> = (
  state: AssistantConnectionState,
  input: In,
) => Out

export interface AssistantConnectionCommand {
  readonly contract: AnyCommandContract
  readonly targetPermitted?: PlainTargetCheck
  // Heterogeneous table; each entry's input type is pinned by its own contract through the
  // `satisfies` below.
  // biome-ignore lint/suspicious/noExplicitAny: see above
  readonly handler: AssistantConnectionHandler<any, unknown>
}

export const ASSISTANT_CONNECTION_COMMANDS_TRPC = {
  update: {
    contract: ASSISTANT_CONNECTION_CONTRACTS.update,
    targetPermitted: humanOnly,
    handler: updateConnection satisfies AssistantConnectionHandler<InputOf<'update'>, unknown>,
  },
  revoke: {
    contract: ASSISTANT_CONNECTION_CONTRACTS.revoke,
    targetPermitted: humanOnly,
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
  ASSISTANT_CONNECTION_CONTRACT_NAMES.filter((name) =>
    isAssistantConnectionCommandExposedOn(name, transport),
  )

export const assistantConnectionRegistryClassificationErrors = (): string[] =>
  registryClassificationErrors(
    Object.values(ASSISTANT_CONNECTION_COMMANDS_TRPC).map((command) => command.contract),
  )
