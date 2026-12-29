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
import type { AssistantConnectionId, MachineId, RepoId, UserId } from '@podium/model'
import { TRPCError } from '@trpc/server'
import type { z } from 'zod'
import type { AgentProfileService } from '../agent-profiles/service'
import {
  agentName,
  CHOICE_FIELDS,
  type ChoiceReader,
  newestPerFamily,
  readFleet,
  rememberedView,
  resolveDefaults,
  spokenModel,
} from '../assistant-mcp/start-options'
import { ToolRefusal } from '../assistant-mcp/tool-refusal'
import type { PlainTargetCheck } from '../plain-command/entry'
import type { AssistantAlertService, AssistantAlertsView } from './notify-service'
import { repoNames } from './repo-names'
import {
  AssistantConnectionNotFound,
  type AssistantConnectionRecord,
  type AssistantConnectionService,
  connectionName,
  NOTHING_REMEMBERED,
  type RememberedChoices,
} from './service'
import type { SignInState } from './sign-ins'

/** Exactly what the assistant-connection family reaches, named. */
export interface AssistantConnectionState {
  readonly connections: Pick<
    AssistantConnectionService,
    'list' | 'updatePolicy' | 'revoke' | 'signInsOf' | 'namesOf'
  >
  /** Its alerts (POD-9406, notify-service.ts). */
  readonly alerts: Pick<AssistantAlertService, 'view' | 'change' | 'test'>
  readonly profiles: Pick<AgentProfileService, 'find'>
  /** The registered repositories the caller may work in. */
  readonly repos: () => Promise<
    readonly { readonly repoId: RepoId | null; readonly path: string }[]
  >
  readonly member: UserId
  /** Who reads machines and models here: the person themself. */
  readonly reader: Pick<ChoiceReader, 'services' | 'principal'>
  /** Throws FORBIDDEN unless the caller is a person. */
  readonly requirePerson: () => void
}

/** One remembered choice: the id Settings chooses by, and what people call it. */
export interface AssistantDefault {
  readonly id: string
  readonly name: string
}

/** What it remembers to run every task with; `null` each: nothing. */
export interface AssistantDefaultsView {
  readonly machine: AssistantDefault | null
  readonly agent: AssistantDefault | null
  readonly model: AssistantDefault | null
  readonly effort: string | null
}

/** A machine the person can have it remember, with the agents and models there. */
export interface AssistantMachineChoice {
  readonly id: MachineId
  readonly name: string
  readonly online: boolean
  readonly agents: readonly {
    readonly id: string
    readonly name: string
    /** The newest of each kind, as the assistant's own list shows them. */
    readonly models: readonly {
      readonly id: string
      readonly name: string
      readonly efforts: readonly string[]
    }[]
  }[]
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
  readonly defaults: AssistantDefaultsView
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

const FORGOTTEN: AssistantDefaultsView = { machine: null, agent: null, model: null, effort: null }

const remembers = (defaults: RememberedChoices): boolean =>
  Object.values(defaults).some((value) => value !== null)

/** The remembered choices of these connections by name; the machines are read once for all. */
async function defaultsViews(
  reader: AssistantConnectionState['reader'],
  rows: readonly AssistantConnectionRecord[],
): Promise<(row: AssistantConnectionRecord) => AssistantDefaultsView> {
  if (!rows.some((row) => remembers(row.defaults))) return () => FORGOTTEN
  const ids = rows.flatMap(({ defaults }) => (defaults.machineId ? [defaults.machineId] : []))
  const [fleet, names] = await Promise.all([
    readFleet(reader),
    reader.services.machines.machineNames(ids),
  ])
  return ({ defaults }) => {
    const said = rememberedView(defaults, fleet, names)
    const one = (id: string | null, name: string | null): AssistantDefault | null =>
      id === null ? null : { id, name: name ?? id }
    return {
      machine: one(defaults.machineId, said.machine),
      agent: one(defaults.agent, said.agent),
      model: one(defaults.model, said.model),
      effort: defaults.effort,
    }
  }
}

/** What the person can have it remember now. */
export async function machineChoices(
  reader: AssistantConnectionState['reader'],
): Promise<AssistantMachineChoice[]> {
  return (await readFleet(reader)).machines.map(({ id, name, online, agents, models }) => ({
    id,
    name,
    online,
    agents: agents.map(({ kind }) => ({
      id: kind,
      name: agentName(kind),
      models: newestPerFamily(models[kind] ?? []).map((model) => ({
        id: model.value,
        name: spokenModel(model),
        efforts: model.efforts ?? [],
      })),
    })),
  }))
}

const connectionView = (
  row: AssistantConnectionRecord,
  defaults: AssistantDefaultsView,
): AssistantConnectionView => ({
  id: row.id,
  clientId: row.clientId,
  name: connectionName(row),
  clientName: row.clientName,
  repos: row.repos,
  agentProfileId: row.agentProfileId,
  defaults,
  createdAt: row.createdAt,
  lastUsedAt: row.lastUsedAt,
  allTasks: row.allTasks,
  paused: row.pausedAt !== null,
})

/** The caller's live connections, each with the state of its sign-in. */
export async function listConnections(
  state: Pick<AssistantConnectionState, 'connections' | 'member' | 'reader'>,
): Promise<AssistantConnectionListed[]> {
  const rows = await state.connections.list(state.member)
  const [signIns, defaultsOf] = await Promise.all([
    state.connections.signInsOf(rows.map((row) => row.id)),
    defaultsViews(state.reader, rows),
  ])
  return rows.map((row) => ({
    ...connectionView(row, defaultsOf(row)),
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

export const asTrpcError = (error: unknown): never => {
  if (error instanceof AssistantConnectionNotFound) {
    throw new TRPCError({ code: 'NOT_FOUND', message: error.message })
  }
  if (error instanceof ToolRefusal) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: error.message })
  }
  throw error
}

type InputOf<N extends AssistantConnectionContractName> = z.infer<
  (typeof ASSISTANT_CONNECTION_CONTRACTS)[N]['input']
>

/** The remembered choices to store, matched and checked as the assistant's own `set_defaults`. */
async function defaultsChange(
  state: AssistantConnectionState,
  id: AssistantConnectionId,
  asked: NonNullable<InputOf<'update'>['defaults']> | null,
): Promise<Partial<RememberedChoices>> {
  if (asked === null) return NOTHING_REMEMBERED
  const row = (await state.connections.list(state.member)).find((each) => each.id === id)
  if (!row) throw new AssistantConnectionNotFound(id)
  const words = Object.fromEntries(
    CHOICE_FIELDS.flatMap((field) => (asked[field] ? [[field, asked[field]]] : [])),
  )
  const clear = CHOICE_FIELDS.filter((field) => asked[field] === null)
  const reader = { ...state.reader, member: state.member, profileId: row.agentProfileId }
  return (await resolveDefaults(reader, words, clear, row.defaults)).change
}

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
  const defaults =
    input.defaults === undefined
      ? undefined
      : await defaultsChange(state, input.id, input.defaults).catch(asTrpcError)
  const row = await state.connections
    .updatePolicy(state.member, input.id, {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.repos === undefined ? {} : { repos: input.repos }),
      ...(agentProfileId === undefined ? {} : { agentProfileId }),
      ...(defaults === undefined ? {} : { defaults }),
      ...(input.allTasks === undefined ? {} : { allTasks: input.allTasks }),
      ...(input.paused === undefined ? {} : { paused: input.paused }),
    })
    .catch(asTrpcError)
  return connectionView(row, (await defaultsViews(state.reader, [row]))(row))
}

export async function revokeConnection(
  state: AssistantConnectionState,
  input: InputOf<'revoke'>,
): Promise<{ id: AssistantConnectionId; revokedAt: string | null }> {
  const row = await state.connections.revoke(state.member, input.id).catch(asTrpcError)
  return { id: row.id, revokedAt: row.revokedAt }
}

export const setAlerts = async (
  state: AssistantConnectionState,
  { id, ...change }: InputOf<'setAlerts'>,
): Promise<AssistantAlertsView> =>
  await state.alerts.change(state.member, id, change).catch(asTrpcError)

export const testAlerts = async (
  state: AssistantConnectionState,
  { id }: InputOf<'testAlerts'>,
): Promise<{ readonly queued: true }> =>
  await state.alerts.test(state.member, id).catch(asTrpcError)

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
  setAlerts: {
    contract: ASSISTANT_CONNECTION_CONTRACTS.setAlerts,
    targetPermitted: humanOnly,
    handler: setAlerts satisfies AssistantConnectionHandler<InputOf<'setAlerts'>, unknown>,
  },
  testAlerts: {
    contract: ASSISTANT_CONNECTION_CONTRACTS.testAlerts,
    targetPermitted: humanOnly,
    handler: testAlerts satisfies AssistantConnectionHandler<InputOf<'testAlerts'>, unknown>,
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
